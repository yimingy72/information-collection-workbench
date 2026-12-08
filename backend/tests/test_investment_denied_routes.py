"""A task stops assigning new investment work to an explicitly denied route."""
import asyncio
import json

import httpx
import pytest

from app.providers import tianyancha as tyc
from test_investment_attempt_logs import ROUTES, EMPTY, events, provider, setup
from test_shared_investment_budget import budget_database


class TrackingLock(asyncio.Lock):
    """Count reservations queued behind the provider's allocation lock."""

    def __init__(self):
        super().__init__()
        self.waiters = 0
        self.waiting = asyncio.Event()
        self.two_waiters = asyncio.Event()

    async def acquire(self):
        if self.locked():
            self.waiters += 1
            self.waiting.set()
            if self.waiters >= 2:
                self.two_waiters.set()
        return await super().acquire()


class GatedPool:
    """Delegate to the isolated PostgreSQL pool, gating one claim call."""

    def __init__(self, pool, gate_call=2):
        self.pool = pool
        self.gate_call = gate_call
        self.calls = 0
        self.claiming = asyncio.Event()
        self.release = asyncio.Event()

    async def fetchrow(self, sql, *args):
        self.calls += 1
        if self.calls == self.gate_call:
            self.claiming.set()
            await self.release.wait()
        return await self.pool.fetchrow(sql, *args)

    async def execute(self, *args):
        return await self.pool.execute(*args)


@pytest.mark.asyncio
@pytest.mark.parametrize("status,payload,error", [
    (200, {"errorCode": 302004, "message": "请登录以使用完整功能"}, tyc.TianyanchaLoginRequired),
    (401, {}, tyc.TianyanchaAccessDenied),
    (403, {}, tyc.TianyanchaAccessDenied),
])
async def test_denied_route_stops_new_pages(setup, caplog, status, payload, error):
    sent = []
    async def handler(request):
        if sent[-1][0] == tyc.investment_scope(ROUTES[0]):
            return httpx.Response(status, json=payload)
        return httpx.Response(200, json=EMPTY)
    source = provider(handler, sent)
    try:
        with pytest.raises(error):
            await source.investments("101")
        assert len(sent) == 1  # The rejected page is never retried elsewhere.
        assert await source.investments("102") == ([], 0)
        assert await source.investments("103") == ([], 0)
        assert [s for s, _ in sent] == [tyc.investment_scope(r) for r in (ROUTES[0], ROUTES[1], ROUTES[1])]
        assert setup.claims == [e["scope"] for e in events(caplog)] == [s for s, _ in sent]
        assert [e["gid"] for e in events(caplog)] == [101, 102, 103]
    finally:
        await source.close()


@pytest.mark.asyncio
async def test_all_denied_stops_without_budget_or_attempt(setup, caplog):
    sent = []
    async def handler(request):
        return httpx.Response(403)
    source = provider(handler, sent)
    try:
        for gid in ("101", "102"):
            with pytest.raises(tyc.TianyanchaAccessDenied):
                await source.investments(gid)
        for gid in ("103", "104"):
            with pytest.raises(tyc.TianyanchaInvestmentRoutesPaused) as caught:
                await asyncio.wait_for(source.investments(gid), 0.5)
            assert not caught.value.retryable
            assert "配额" not in str(caught.value) and "秒" not in str(caught.value)
        assert len(sent) == len(setup.claims) == len(events(caplog)) == 2
        assert not source._usable_invest_routes()
    finally:
        await source.close()


@pytest.mark.asyncio
async def test_inflight_success_survives_pause_and_retirement(setup, caplog):
    sent = []
    entered, release = asyncio.Event(), asyncio.Event()
    async def handler(request):
        if json.loads(request.content)["gid"] == "101":
            entered.set()
            await release.wait()
            return httpx.Response(200, json=EMPTY)
        return httpx.Response(403)
    source = provider(handler, sent)
    source._proxy_routes = ROUTES[:1]
    pending = asyncio.create_task(source.investments("101"))
    try:
        await entered.wait()
        client = source._clients[ROUTES[0]]
        with pytest.raises(tyc.TianyanchaAccessDenied):
            await source.investments("102")
        assert not client.is_closed and source._client_users[client] == 1
        with pytest.raises(tyc.TianyanchaInvestmentRoutesPaused):
            await source.investments("103")
        # Actual config refresh retires A while its admitted response is pending.
        async def load():
            return {"proxy_pool_nodes": [{"url": ROUTES[1], "capabilities": {"tyc_ok": True}}]}
        source._config_loader = load
        await source.refresh_routes()
        assert not client.is_closed and client in source._retired_clients
        release.set()
        assert await pending == ([], 0)
        assert client.is_closed and not source._client_users
        assert len(sent) == len(setup.claims) == len(events(caplog)) == 2
    finally:
        release.set()
        await asyncio.gather(pending, return_exceptions=True)
        await source.close()


@pytest.mark.asyncio
async def test_refresh_readd_and_new_client_do_not_clear_pause(setup):
    sent = []
    active = ROUTES[:]
    async def load():
        return {"proxy_pool_nodes": [{"url": r, "capabilities": {"tyc_ok": True}} for r in active]}
    async def handler(request):
        return httpx.Response(403) if len(sent) == 1 else httpx.Response(200, json=EMPTY)
    source = provider(handler, sent)
    source._config_loader = load
    try:
        with pytest.raises(tyc.TianyanchaAccessDenied):
            await source.investments("101")
        old = source._clients[ROUTES[0]]
        active[:] = ROUTES[1:]
        source._refresh_after = 0
        await source.refresh_routes()
        assert old.is_closed
        active[:] = ROUTES
        source._refresh_after = 0
        await source.refresh_routes()
        assert ROUTES[0] in source._proxy_routes
        assert source._client_for(ROUTES[0]) is not old
        for gid in ("102", "103", "104"):
            assert await source.investments(gid) == ([], 0)
        assert [s for s, _ in sent][1:] == [tyc.investment_scope(ROUTES[1])] * 3
        assert source._route_is_usable(0)  # Search qualification is unchanged.
    finally:
        await source.close()


@pytest.mark.asyncio
async def test_instances_are_isolated(setup):
    sent = []
    async def denied(request):
        return httpx.Response(403)
    async def healthy(request):
        return httpx.Response(200, json=EMPTY)
    first, second = provider(denied, sent), provider(healthy, sent)
    try:
        with pytest.raises(tyc.TianyanchaAccessDenied):
            await first.investments("101")
        assert await second.investments("102") == ([], 0)
        assert [s for s, _ in sent] == [tyc.investment_scope(ROUTES[0])] * 2
        assert first._investment_denied_routes == {ROUTES[0]}
        assert not second._investment_denied_routes
    finally:
        await first.close()
        await second.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("status,payload,error", [
    (200, {"errorCode": 302004}, tyc.TianyanchaAccessUnconfirmed),
    (429, {}, tyc.ProviderRateLimited),
    (418, {}, tyc.WafBlocked),
    (419, {}, tyc.EgressBanned),
])
async def test_other_refusals_do_not_create_task_pause(setup, status, payload, error):
    sent = []
    async def handler(request):
        return httpx.Response(status, json=payload, headers={"Retry-After": "90"})
    source = provider(handler, sent)
    try:
        with pytest.raises(error) as caught:
            await source.investments("101")
        assert not source._investment_denied_routes
        assert len(sent) == len(setup.claims) == (2 if status == 419 else 1)
        if status == 429:
            assert caught.value.delay == 90
        if status == 200:
            with pytest.raises(error):
                await source.investments("102")
            with pytest.raises(error):
                await source.investments("103")
            assert sent[0][0] == sent[2][0]
    finally:
        await source.close()


@pytest.mark.asyncio
async def test_search_denial_does_not_pause_investment(setup, caplog):
    paths = []
    def handler(request):
        paths.append(request.url.path)
        return httpx.Response(403) if request.url.path == tyc.SEARCH_URL else httpx.Response(200, json=EMPTY)
    source = tyc.AnonymousTianyancha("https://fixture.invalid", retries=0, proxy=ROUTES[:1],
                                   transport_factory=lambda route: httpx.MockTransport(handler))
    try:
        with pytest.raises(tyc.TianyanchaAccessDenied):
            await source.search("fixture")
        assert await source.investments("101") == ([], 0)
        assert not source._investment_denied_routes
        assert paths == [tyc.SEARCH_URL, tyc.INVEST_URL]
        assert len(setup.claims) == len(events(caplog)) == 1
    finally:
        await source.close()


@pytest.mark.asyncio
async def test_pause_serializes_with_already_started_reservation(setup, caplog):
    sent = []
    first_entered, deny, claiming, grant = (asyncio.Event() for _ in range(4))
    original = setup.fetchrow
    calls = 0
    async def claim(*args):
        nonlocal calls
        calls += 1
        if calls == 2:
            claiming.set()
            await grant.wait()
        return await original(*args)
    setup.fetchrow = claim
    async def handler(request):
        if json.loads(request.content)["gid"] == "101":
            first_entered.set()
            await deny.wait()
            return httpx.Response(403)
        return httpx.Response(200, json=EMPTY)
    source = provider(handler, sent)
    source._proxy_routes = ROUTES[:1]
    first = asyncio.create_task(source.investments("101"))
    second = None
    try:
        await first_entered.wait()
        second = asyncio.create_task(source.investments("102"))
        await claiming.wait()
        deny.set()
        await asyncio.sleep(0)
        assert not first.done()  # Refusal waits for the already admitted claim.
        grant.set()
        with pytest.raises(tyc.TianyanchaAccessDenied):
            await first
        assert await second == ([], 0)
        with pytest.raises(tyc.TianyanchaInvestmentRoutesPaused):
            await source.investments("103")
        assert calls == len(sent) == len(setup.claims) == len(events(caplog)) == 2
    finally:
        deny.set()
        grant.set()
        await asyncio.gather(*(t for t in (first, second) if t), return_exceptions=True)
        await source.close()


@pytest.mark.asyncio
async def test_queued_reservation_cannot_take_ticket_after_denial(setup, caplog):
    """A reservation only queued when the refusal arrives must not buy a ticket.

    The holder owns the allocation lock and has entered the shared-budget claim;
    whether its ticket is committed when the pause is observed is not asserted.
    It is treated as an already-started claim and may finish. The queued
    reservation has not started the claim yet. Recording the pause only after
    acquiring the lock lets that reservation win the lock first, start a new
    claim and send after the denial response. The barrier below makes the lock
    order deterministic without wall-clock sleeps.
    """
    sent = []
    first_entered, deny, holder_claiming, release_holder = (
        asyncio.Event() for _ in range(4)
    )
    original = setup.fetchrow
    calls = 0

    async def claim(*args):
        nonlocal calls
        calls += 1
        if calls == 2:
            holder_claiming.set()
            await release_holder.wait()
        return await original(*args)

    setup.fetchrow = claim

    async def handler(request):
        if json.loads(request.content)["gid"] == "101":
            first_entered.set()
            await deny.wait()
            return httpx.Response(403)
        return httpx.Response(200, json=EMPTY)

    source = provider(handler, sent)
    source._proxy_routes = ROUTES[:1]
    allocation = TrackingLock()
    source._allocation_lock = allocation
    first = holder = queued = None
    try:
        first = asyncio.create_task(source.investments("101"))
        await first_entered.wait()
        holder = asyncio.create_task(source.investments("103"))
        await holder_claiming.wait()  # Holder owns the lock and has entered the claim.
        queued = asyncio.create_task(source.investments("102"))
        await allocation.waiting.wait()
        assert allocation.waiters == 1
        deny.set()
        # The refusal is now waiting behind the queued reservation.
        await allocation.two_waiters.wait()
        assert not first.done()
        release_holder.set()
        with pytest.raises(tyc.TianyanchaAccessDenied):
            await first
        assert await holder == ([], 0)  # Already-started claim finishes.
        with pytest.raises(tyc.TianyanchaInvestmentRoutesPaused):
            await queued
        assert calls == len(setup.claims) == len(sent) == len(events(caplog)) == 2
        assert [body["gid"] for _, body in sent] == ["101", "103"]
    finally:
        deny.set()
        release_holder.set()
        await asyncio.gather(
            *(task for task in (first, holder, queued) if task), return_exceptions=True
        )
        await source.close()


@pytest.mark.asyncio
async def test_queued_reservation_does_not_use_shared_ticket_after_denial(
    budget_database, caplog
):
    """The same barrier against the real shared-budget SQL and ticket count."""
    import logging

    pool, _, _ = budget_database
    caplog.set_level(logging.INFO, logger=tyc.__name__)
    gated = GatedPool(pool)
    tyc.configure_investment_budget(gated)
    sent = []
    first_entered, deny = asyncio.Event(), asyncio.Event()

    async def handler(request):
        if json.loads(request.content)["gid"] == "101":
            first_entered.set()
            await deny.wait()
            return httpx.Response(403)
        return httpx.Response(200, json=EMPTY)

    source = provider(handler, sent)
    source._proxy_routes = ROUTES[:1]
    allocation = TrackingLock()
    source._allocation_lock = allocation
    first = holder = queued = None
    try:
        first = asyncio.create_task(source.investments("101"))
        await first_entered.wait()
        holder = asyncio.create_task(source.investments("103"))
        await gated.claiming.wait()  # Holder owns the lock and has entered the claim.
        queued = asyncio.create_task(source.investments("102"))
        await allocation.waiting.wait()
        assert allocation.waiters == 1
        deny.set()
        await allocation.two_waiters.wait()
        gated.release.set()
        with pytest.raises(tyc.TianyanchaAccessDenied):
            await first
        assert await holder == ([], 0)
        with pytest.raises(tyc.TianyanchaInvestmentRoutesPaused):
            await queued
        assert gated.calls == len(sent) == len(events(caplog)) == 2
        assert await pool.fetchval(
            "SELECT used FROM provider_rate_windows WHERE scope=$1",
            tyc.investment_scope(ROUTES[0]),
        ) == 2
    finally:
        deny.set()
        gated.release.set()
        await asyncio.gather(
            *(task for task in (first, holder, queued) if task), return_exceptions=True
        )
        await source.close()
        tyc.configure_investment_budget(None)


@pytest.mark.asyncio
async def test_original_shared_pg_tickets_and_logs(budget_database, caplog):
    import logging
    pool, _, _ = budget_database
    tyc.configure_investment_budget(pool)
    caplog.set_level(logging.INFO, logger=tyc.__name__)
    sent = []
    async def handler(request):
        return httpx.Response(403) if len(sent) == 1 else httpx.Response(200, json=EMPTY)
    source = provider(handler, sent)
    try:
        with pytest.raises(tyc.TianyanchaAccessDenied):
            await source.investments("101")
        for gid in ("102", "103"):
            assert await source.investments(gid) == ([], 0)
        assert [e["scope"] for e in events(caplog)] == [s for s, _ in sent]
        for route, expected in zip(ROUTES, (1, 2)):
            assert await pool.fetchval("SELECT used FROM provider_rate_windows WHERE scope=$1",
                                       tyc.investment_scope(route)) == expected
    finally:
        await source.close()
        tyc.configure_investment_budget(None)
