"""Investment denial retries: per-page failover, backoff, and provable terminal.

No test reaches Tianyancha. Every request goes through an in-memory transport,
and the shared budget is the small fixture pool unless the test opts into the
isolated PostgreSQL database explicitly.
"""
from __future__ import annotations

import asyncio
import json

import httpx
import pytest

from app.providers import tianyancha as tyc
from test_investment_attempt_logs import ROUTES, EMPTY, events, provider, setup
from test_shared_investment_budget import budget_database

MANY_ROUTES = ROUTES + [
    "http://user:secret@route-c.invalid:80",
    "http://user:secret@route-d.invalid:80",
]

DENY = {"state": "error", "errorCode": 302004, "message": "未取得数据"}
LOGIN = {"errorCode": 302004, "message": "请登录以使用完整功能"}


class FakeClock:
    def __init__(self, start: float = 1000.0) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now


def install_fake_clock(monkeypatch, start: float = 1000.0):
    clock = FakeClock(start)
    sleeps: list[float] = []

    async def fake_sleep(seconds: float) -> None:
        sleeps.append(seconds)
        clock.now += seconds
        await asyncio.sleep(0)

    monkeypatch.setattr(tyc, "_invest_clock", clock)
    monkeypatch.setattr(tyc, "_invest_sleep", fake_sleep)
    return clock, sleeps


def terminal_events(caplog):
    return [
        json.loads(record.getMessage().split(" ", 1)[1])
        for record in caplog.records
        if record.name == tyc.__name__
        and record.getMessage().startswith("tyc_investment_page_terminal ")
    ]


def retry_events(caplog):
    return [
        json.loads(record.getMessage().split(" ", 1)[1])
        for record in caplog.records
        if record.name == tyc.__name__
        and record.getMessage().startswith("tyc_investment_page_retry ")
    ]


@pytest.mark.asyncio
async def test_denied_page_retries_another_exit_and_succeeds(setup, caplog):
    sent: list[tuple[str, dict]] = []

    async def handler(request):
        if sent[-1][0] == tyc.investment_scope(ROUTES[0]):
            return httpx.Response(200, json=LOGIN)
        return httpx.Response(200, json=EMPTY)

    source = provider(handler, sent)
    try:
        assert await source.investments("101") == ([], 0)
        assert [scope for scope, _ in sent] == [
            tyc.investment_scope(ROUTES[0]),
            tyc.investment_scope(ROUTES[1]),
        ]
        assert setup.claims == [scope for scope, _ in sent]
        logs = events(caplog)
        assert len(logs) == len(sent) == 2
        assert logs[0]["denial"] == "login"
        assert logs[0]["message_hash"] and logs[0]["response_kind"] == "login_required"
        assert logs[1]["denial"] is None
        # A 302004/login answer for one page never invents a quota strike.
        assert tyc.investment_quota_strikes(ROUTES[0]) == 0
        assert tyc.investment_cooldown_remaining(ROUTES[0]) > 0
    finally:
        await source.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("status,payload,kind,error_code", [
    (200, {"errorCode": "302004"}, "302004", "302004"),
    (401, {}, "http_401", None),
    (403, {}, "http_403", None),
])
async def test_each_denial_shape_is_page_local(
    setup, caplog, status, payload, kind, error_code
):
    sent: list[tuple[str, dict]] = []

    async def handler(request):
        if sent[-1][0] == tyc.investment_scope(ROUTES[0]):
            return httpx.Response(status, json=payload)
        return httpx.Response(200, json=EMPTY)

    source = provider(handler, sent)
    try:
        assert await source.investments("101") == ([], 0)
        assert len(sent) == 2
        first = events(caplog)[0]
        assert first["denial"] == kind
        assert (None if error_code is None else str(first["error_code"])) == error_code
        assert first["http_status"] == status
    finally:
        await source.close()


@pytest.mark.asyncio
async def test_all_denied_round_backoff_then_new_exit_succeeds(
    setup, monkeypatch, caplog
):
    clock, sleeps = install_fake_clock(monkeypatch)
    source = provider(lambda request: httpx.Response(403), [])
    sent: list[tuple[str, dict]] = []
    source._proxy_routes = MANY_ROUTES[:3]

    async def handler(request):
        route = sent[-1][0]
        if route == tyc.investment_scope(MANY_ROUTES[3]):
            return httpx.Response(200, json=EMPTY)
        return httpx.Response(403)

    # Reuse the provider but swap its transport handler and keep the same
    # in-memory route factory.
    def factory(route):
        async def send(request):
            sent.append((tyc.investment_scope(route), json.loads(request.content)))
            return await handler(request)
        return httpx.MockTransport(send)

    source._transport_factory = factory

    async def reschedule(seconds: float) -> None:
        sleeps.append(seconds)
        clock.now += seconds
        # The main thread adds a newly verified exit while the page is in its
        # backoff, and the cursor starts the next round at that exit.
        if len(source._proxy_routes) == 3:
            source._proxy_routes = MANY_ROUTES[:4]
            source._proxy_index = 3
        await asyncio.sleep(0)

    monkeypatch.setattr(tyc, "_invest_sleep", reschedule)

    try:
        assert await source.investments("101") == ([], 0)
        assert [scope for scope, _ in sent] == [
            tyc.investment_scope(route) for route in MANY_ROUTES[:4]
        ]
        assert sleeps == [tyc.INVEST_PAGE_RETRY_BASE_SECONDS]
        retries = retry_events(caplog)
        assert [event["delay_seconds"] for event in retries] == [60.0]
        assert retries[0]["denied_routes"] == 3
    finally:
        await source.close()


@pytest.mark.asyncio
async def test_persistent_denial_terminates_with_complete_evidence(
    setup, monkeypatch, caplog
):
    _, sleeps = install_fake_clock(monkeypatch)
    sent: list[tuple[str, dict]] = []

    async def handler(request):
        return httpx.Response(200, json=DENY)

    source = provider(handler, sent)
    source._proxy_routes = MANY_ROUTES[:3]
    try:
        with pytest.raises(tyc.TianyanchaInvestmentPageExhausted) as caught:
            await source.investments("101")
        error = caught.value
        assert not error.retryable
        assert error.attempts == 2 * 3 == len(sent)
        assert sleeps == [tyc.INVEST_PAGE_RETRY_BASE_SECONDS]
        assert len(error.evidence) == 3
        assert {item["scope"] for item in error.evidence} == {
            tyc.investment_scope(route) for route in MANY_ROUTES[:3]
        }
        assert all(item["kind"] == "302004" for item in error.evidence)
        assert all(item["consecutive_denials"] == 2 for item in error.evidence)
        assert all(item["message_hash"] for item in error.evidence)

        attempts = events(caplog)
        assert len(attempts) == len(sent) == len(setup.claims) == 6
        assert all(event["denial"] == "302004" for event in attempts)
        assert all(event["message_hash"] for event in attempts)
        [terminal] = terminal_events(caplog)
        assert terminal["rounds"] == 2
        assert terminal["physical_attempts"] == 6
        assert terminal["routes"] == 3
        assert len(terminal["evidence"]) == 3
        assert "route-a" not in json.dumps(terminal)
    finally:
        await source.close()



@pytest.mark.asyncio
async def test_page_retry_keeps_one_packet_in_flight(setup, monkeypatch):
    install_fake_clock(monkeypatch)
    sent: list[tuple[str, dict]] = []
    active = peak = 0

    async def handler(request):
        nonlocal active, peak
        active += 1
        peak = max(peak, active)
        try:
            await asyncio.sleep(0)
            return httpx.Response(403)
        finally:
            active -= 1

    source = provider(handler, sent)
    try:
        with pytest.raises(tyc.TianyanchaInvestmentPageExhausted):
            await source.investments("101")
        assert peak == 1
        assert len(sent) == 2 * len(ROUTES)
    finally:
        await source.close()



@pytest.mark.asyncio
async def test_egress_banned_exit_does_not_stall_page_retry(setup, monkeypatch, caplog):
    _, sleeps = install_fake_clock(monkeypatch)
    sent: list[tuple[str, dict]] = []
    routes = MANY_ROUTES[:3]
    banned = tyc.investment_scope(routes[0])

    async def handler(request):
        if sent[-1][0] == banned:
            return httpx.Response(419)
        return httpx.Response(403)

    source = provider(handler, sent)
    source._proxy_routes = routes
    try:
        with pytest.raises(tyc.TianyanchaInvestmentPageExhausted) as caught:
            await source.investments("101")
        # A 419 exit is skipped rather than making the page wait for its
        # one-hour egress cooldown. Only the two denying exits are evidence.
        assert sleeps == [tyc.INVEST_PAGE_RETRY_BASE_SECONDS]
        assert [item["scope"] for item in caught.value.evidence] == [
            tyc.investment_scope(route) for route in routes[1:]
        ]
        assert len(sent) == 5
    finally:
        await source.close()


@pytest.mark.asyncio
async def test_cancellation_during_backoff_is_prompt(setup, monkeypatch, caplog):
    clock = FakeClock()
    sleeping = asyncio.Event()
    never = asyncio.Event()
    sleeps: list[float] = []

    async def blocking_sleep(seconds: float) -> None:
        sleeps.append(seconds)
        clock.now += seconds
        sleeping.set()
        await never.wait()

    monkeypatch.setattr(tyc, "_invest_clock", clock)
    monkeypatch.setattr(tyc, "_invest_sleep", blocking_sleep)
    sent: list[tuple[str, dict]] = []

    async def handler(request):
        return httpx.Response(403)

    source = provider(handler, sent)
    task = asyncio.create_task(source.investments("101"))
    try:
        await asyncio.wait_for(sleeping.wait(), timeout=2)
        assert len(sent) == len(ROUTES)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert len(sent) == len(ROUTES)
        assert sleeps == [tyc.INVEST_PAGE_RETRY_BASE_SECONDS]
        assert not terminal_events(caplog)
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await source.close()


@pytest.mark.asyncio
async def test_page_retry_respects_shared_budget(budget_database, monkeypatch, caplog):
    install_fake_clock(monkeypatch)
    pool, _, _ = budget_database
    tyc.configure_investment_budget(pool)
    sent: list[tuple[str, dict]] = []

    async def handler(request):
        return httpx.Response(403)

    source = provider(handler, sent)
    try:
        with pytest.raises(tyc.TianyanchaInvestmentPageExhausted):
            await asyncio.wait_for(source.investments("101"), timeout=5)
        assert len(sent) == 2 * len(ROUTES)
        for route in ROUTES:
            assert await pool.fetchval(
                "SELECT used FROM provider_rate_windows WHERE scope=$1",
                tyc.investment_scope(route),
            ) == 2
    finally:
        await source.close()
        tyc.configure_investment_budget(None)
