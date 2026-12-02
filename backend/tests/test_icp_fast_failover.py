"""Fast egress failover for ICP: dead exits are skipped, sessions rebind at once.

The product rules require the shared PostgreSQL page budget for every business
HTTP request, including proxy detection, so lane probes are exercised through
injected probe callables here instead of real sockets.
"""
import asyncio
import time
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest

from app import miit, proxy_pool
from app.proxy_pool import ProxyPoolError
from proxy_helpers import proxy_config


@pytest.fixture
def virtual_time(monkeypatch):
    clock = SimpleNamespace(now=100.0, waits=[])

    async def sleep(seconds):
        clock.waits.append(seconds)
        clock.now += seconds

    monkeypatch.setattr(
        miit.asyncio, "get_running_loop",
        lambda: SimpleNamespace(time=lambda: clock.now),
    )
    monkeypatch.setattr(miit.asyncio, "sleep", sleep)
    return clock


class _Repo:
    def __init__(self, proxies=5):
        self.proxies = proxies
        self.results = []
        self.cache_writes = []

    async def get_runtime_config(self):
        return proxy_config(self.proxies)

    async def upsert_entity(self, provider, external_id, name, payload):
        return uuid4()

    async def add_result(self, *args):
        self.results.append(args)

    async def upsert_icp_company_cache(self, *args):
        self.cache_writes.append(args)

    async def update_icp_company(self, *args, **kwargs):
        pass


async def _fail_times(scheduler, index, times, *, deadly=True):
    for _ in range(times):
        _, claimed, generation = await scheduler.acquire(index)
        await scheduler.release(claimed)
        await scheduler.rotate(claimed, generation, failed=True, deadly=deadly)


# --- egress health state machine -------------------------------------------


@pytest.mark.asyncio
async def test_three_consecutive_failures_quarantine_exit_and_skip_it(virtual_time):
    async def probe(route):  # must not run before the recovery window
        raise AssertionError("probe ran too early")

    scheduler = miit._IcpProxyPoolScheduler(
        ["http://a.test:8080", "http://b.test:8080"], 5,
        pause_seconds=0, min_interval_seconds=0,
        failure_threshold=3, recovery_seconds=600, success_threshold=2, probe=probe,
    )
    await _fail_times(scheduler, 0, 2)
    assert scheduler.health[0].state == "suspect"

    await _fail_times(scheduler, 0, 1)
    assert scheduler.health[0].state == "dead"
    assert scheduler.health[0].consecutive_failures == 3

    # A dead exit is skipped even when the company still prefers it.
    route, index, _ = await scheduler.acquire(0)
    assert route == "http://b.test:8080" and index == 1
    await scheduler.release(index)
    assert scheduler.live_egress_count() == 1


@pytest.mark.asyncio
async def test_suspect_exit_is_queued_behind_healthy_exits(virtual_time):
    scheduler = miit._IcpProxyPoolScheduler(
        ["http://a.test:8080", "http://b.test:8080"], 5,
        pause_seconds=0, min_interval_seconds=0,
        failure_threshold=3, recovery_seconds=600, success_threshold=2,
        probe=lambda route: asyncio.sleep(0),
    )
    _, index, generation = await scheduler.acquire(0)
    await scheduler.release(index)
    await scheduler.rotate(0, generation, failed=True)
    assert scheduler.health[0].state == "suspect"

    route, index, _ = await scheduler.acquire()
    assert route == "http://b.test:8080"
    await scheduler.release(index)


@pytest.mark.asyncio
async def test_dead_exit_recovers_only_when_the_probe_window_passes(virtual_time):
    probes = []

    async def probe(route):
        probes.append((route, virtual_time.now))

    scheduler = miit._IcpProxyPoolScheduler(
        ["http://a.test:8080"], 5,
        pause_seconds=0, min_interval_seconds=0,
        failure_threshold=3, recovery_seconds=600, success_threshold=2, probe=probe,
    )
    await _fail_times(scheduler, 0, 3)
    assert scheduler.health[0].state == "dead"

    with pytest.raises(miit.IcpEgressUnavailable, match="出口均已失效"):
        await scheduler.acquire()
    assert probes == []

    virtual_time.now += 599
    with pytest.raises(miit.IcpEgressUnavailable):
        await scheduler.acquire()
    assert probes == []

    virtual_time.now += 1
    route, index, _ = await scheduler.acquire()
    assert route == "http://a.test:8080" and index == 0
    assert probes == [("http://a.test:8080", 700.0)]
    assert scheduler.health[0].state == "healthy"
    assert scheduler.health[0].consecutive_failures == 0
    await scheduler.release(index)


@pytest.mark.asyncio
async def test_failed_recovery_probe_keeps_exit_dead_and_fails_fast(virtual_time):
    async def probe(route):
        raise ProxyPoolError("代理 TCP 连接失败或超时")

    scheduler = miit._IcpProxyPoolScheduler(
        ["http://a.test:8080"], 5,
        pause_seconds=0, min_interval_seconds=0,
        failure_threshold=3, recovery_seconds=600, success_threshold=2, probe=probe,
    )
    await _fail_times(scheduler, 0, 3)
    virtual_time.now += 600

    with pytest.raises(miit.IcpEgressUnavailable):
        await scheduler.acquire()
    assert scheduler.health[0].state == "dead"
    # The next probe is another full recovery window away, not a hot loop.
    virtual_time.now += 599
    with pytest.raises(miit.IcpEgressUnavailable):
        await scheduler.acquire()


@pytest.mark.asyncio
async def test_two_successes_restore_health_after_a_failure(virtual_time):
    scheduler = miit._IcpProxyPoolScheduler(
        ["http://a.test:8080"], 5,
        pause_seconds=0, min_interval_seconds=0,
        failure_threshold=3, recovery_seconds=600, success_threshold=2,
        probe=lambda route: asyncio.sleep(0),
    )
    _, index, generation = await scheduler.acquire(0)
    await scheduler.release(index)
    await scheduler.rotate(0, generation, failed=True)
    assert scheduler.health[0].state == "suspect"

    await scheduler.mark_success(0)
    assert scheduler.health[0].consecutive_failures == 0
    assert scheduler.health[0].state == "suspect"

    await scheduler.mark_success(0)
    assert scheduler.health[0].state == "healthy"


@pytest.mark.asyncio
async def test_probe_skips_when_shared_budget_is_cooling(virtual_time):
    from app.icp_budget import IcpProxyCooling

    async def probe(route):
        raise IcpProxyCooling(8)

    scheduler = miit._IcpProxyPoolScheduler(
        ["http://a.test:8080"], 5, pause_seconds=0, min_interval_seconds=0,
        failure_threshold=3, recovery_seconds=600, success_threshold=2, probe=probe,
    )
    summary = await scheduler.probe_routes(["http://a.test:8080"])
    # A cooling/rate-limited entry is not proof of death and stays selectable.
    assert summary == {"probed": 1, "passed": 0, "failed": 0, "skipped": 1}
    assert scheduler.health[0].state == "healthy"
    route, index, _ = await scheduler.acquire()
    assert route == "http://a.test:8080"
    await scheduler.release(index)


@pytest.mark.asyncio
async def test_skipped_recovery_probe_does_not_hot_loop(virtual_time):
    from app.icp_budget import IcpProxyCooling

    calls = []

    async def probe(route):
        calls.append(route)
        if len(calls) > 5:
            # Fail the test instead of hanging the suite if the loop regresses.
            raise asyncio.CancelledError
        raise IcpProxyCooling(8)

    scheduler = miit._IcpProxyPoolScheduler(
        ["http://a.test:8080"], 5, pause_seconds=0, min_interval_seconds=0,
        failure_threshold=3, recovery_seconds=600, success_threshold=2, probe=probe,
    )
    await _fail_times(scheduler, 0, 3)
    virtual_time.now += 600

    with pytest.raises(miit.IcpEgressUnavailable):
        await scheduler.acquire()
    assert calls == ["http://a.test:8080"]
    assert scheduler.health[0].last_probe_at == 700.0

    # A skipped probe keeps the exit dead but waits another full window.
    virtual_time.now += 599
    with pytest.raises(miit.IcpEgressUnavailable):
        await scheduler.acquire()
    assert calls == ["http://a.test:8080"]


# --- pre-lane probes in the live collect path -------------------------------


@pytest.mark.asyncio
async def test_all_probes_failing_stops_before_any_page_timeout(monkeypatch):
    probed = []

    async def failing_probe(route):
        probed.append(route)
        raise ProxyPoolError("代理 TCP 连接失败或超时")

    async def page(*args, **kwargs):
        raise AssertionError("a dead exit must never enter a page lane")

    monkeypatch.setattr(miit, "_build_egress_probe", lambda repo, config: failing_probe)
    monkeypatch.setattr(miit, "_fetch_page", page)
    monkeypatch.setattr(miit, "_warmup_ready_proxies", lambda *a, **k: asyncio.sleep(0))
    started = time.monotonic()
    errors = await miit.collect_icp(_Repo(1), uuid4(), ["A"])
    elapsed = time.monotonic() - started

    assert len(errors) == 1 and "存活探测全部失败" in errors[0]
    assert probed == ["http://proxy0.test:8080"]
    # The 90s page timeout was never reached; a failed probe fails in seconds.
    assert elapsed < 1.0


@pytest.mark.asyncio
async def test_passing_probes_keep_their_lanes_and_only_dead_entries_are_dropped(monkeypatch):
    routes = []

    async def probe(route):
        if route == "http://proxy0.test:8080":
            raise ProxyPoolError("代理访问工信部超时（8 秒）")

    async def page(client, name, page, **kwargs):
        routes.append(kwargs.get("route_proxy"))
        return {"rows": [], "pages": 1, "total": 0}

    async def warmup(*args, **kwargs):
        return {}

    monkeypatch.setattr(miit, "_build_egress_probe", lambda repo, config: probe)
    monkeypatch.setattr(miit, "_fetch_page", page)
    monkeypatch.setattr(miit, "_warmup_ready_proxies", warmup)
    monkeypatch.setattr(miit, "ICP_CONCURRENCY", 2)
    monkeypatch.setattr(miit.settings, "icp_proxy_request_gap_seconds", 0)
    monkeypatch.setattr(miit.settings, "icp_batch_pause_seconds", 0.01)

    assert await miit.collect_icp(_Repo(2), uuid4(), ["A", "B"]) == []
    assert routes and set(routes) == {"http://proxy1.test:8080"}


# --- fast rebinding after a failed page ------------------------------------


@pytest.mark.asyncio
async def test_page_failure_unbinds_company_session_and_switches_egress(monkeypatch):
    calls = []

    async def page(client, name, pageno, **kwargs):
        calls.append((kwargs.get("route_proxy"), kwargs.get("session_key")))
        if len(calls) == 1:
            raise miit.IcpPageError("请求超时（不超过 90 秒）")
        return {"rows": [], "pages": 1, "total": 0}

    monkeypatch.setattr(miit, "_fetch_page", page)
    monkeypatch.setattr(miit, "ICP_CONCURRENCY", 1)
    monkeypatch.setattr(miit.settings, "icp_proxy_request_gap_seconds", 0)
    monkeypatch.setattr(miit.settings, "icp_batch_pause_seconds", 0.01)

    assert await miit.collect_icp(_Repo(2), uuid4(), ["A"]) == []
    assert len(calls) == 2
    # One failed page is enough: a different healthy exit and a brand new
    # YMICP session key (generation rotated), instead of the 180s sticky bind.
    assert calls[0][0] != calls[1][0]
    assert calls[0][1] != calls[1][1]


# --- proxy_pool.probe_egress ------------------------------------------------


class _Writer:
    def __init__(self):
        self.closed = False

    def close(self):
        self.closed = True

    async def wait_closed(self):
        pass


def _fake_tcp(monkeypatch):
    writers = []

    async def accept(host, port):
        writer = _Writer()
        writers.append(writer)
        return object(), writer

    monkeypatch.setattr(proxy_pool.asyncio, "open_connection", accept)
    return writers


class _ChallengeClient:
    def __init__(self, status=521, error=None):
        self.status = status
        self.error = error
        self.timeouts = []

    def __call__(self, **kwargs):
        client = self

        class _Context:
            async def __aenter__(self):
                client.timeouts.append(kwargs.get("timeout"))
                return client

            async def __aexit__(self, *args):
                pass

        return _Context()

    async def get(self, url):
        if self.error is not None:
            raise self.error
        return httpx.Response(self.status, request=httpx.Request("GET", url))


@pytest.mark.asyncio
async def test_probe_egress_stops_on_tcp_failure_without_http(monkeypatch):
    async def refuse(host, port):
        raise ConnectionRefusedError

    def http_must_not_start(**kwargs):
        raise AssertionError("HTTP probe must not start after TCP failure")

    monkeypatch.setattr(proxy_pool.asyncio, "open_connection", refuse)
    monkeypatch.setattr(proxy_pool.httpx, "AsyncClient", http_must_not_start)
    with pytest.raises(ProxyPoolError, match="TCP"):
        await proxy_pool.probe_egress(
            "http://proxy.test:8080", connect_timeout=3, http_timeout=8
        )


@pytest.mark.asyncio
async def test_probe_egress_http_timeout_is_bounded_and_marks_unusable(monkeypatch):
    _fake_tcp(monkeypatch)
    client = _ChallengeClient(
        error=httpx.ReadTimeout(
            "read timed out", request=httpx.Request("GET", proxy_pool.ICP_PROBE_URL)
        )
    )
    monkeypatch.setattr(proxy_pool.httpx, "AsyncClient", client)
    started = time.monotonic()
    with pytest.raises(ProxyPoolError, match="超时"):
        await proxy_pool.probe_egress(
            "http://proxy.test:8080", connect_timeout=3, http_timeout=8
        )
    assert time.monotonic() - started < 1.0
    assert client.timeouts


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [200, 521])
async def test_probe_egress_accepts_homepage_and_challenge(monkeypatch, status):
    _fake_tcp(monkeypatch)
    monkeypatch.setattr(proxy_pool.httpx, "AsyncClient", _ChallengeClient(status=status))
    await proxy_pool.probe_egress("http://proxy.test:8080", connect_timeout=3, http_timeout=8)


@pytest.mark.asyncio
async def test_probe_egress_rejects_unexpected_status(monkeypatch):
    _fake_tcp(monkeypatch)
    monkeypatch.setattr(proxy_pool.httpx, "AsyncClient", _ChallengeClient(status=403))
    with pytest.raises(ProxyPoolError, match="HTTP 403"):
        await proxy_pool.probe_egress("http://proxy.test:8080", connect_timeout=3, http_timeout=8)


# --- shared-budget wiring ---------------------------------------------------


def test_proxy_budget_scopes_use_the_same_keys_as_ymicp():
    config = {
        "manual_proxies": [
            {"id": "m1", "scheme": "http", "host": "p.test", "port": 8080,
             "username": "", "password": "", "enabled": True, "status": "ready"},
            {"id": "m2", "scheme": "http", "host": "q.test", "port": 8081,
             "username": "", "password": "", "enabled": False, "status": "ready"},
        ],
        "proxy_pool_nodes": [{"id": "n1", "url": "socks5://r.test:1080", "status": "active"}],
    }
    assert miit._proxy_budget_scopes(config) == {
        "http://p.test:8080": "proxy:m1",
        "socks5://r.test:1080": "proxy:n1",
    }


def test_egress_probe_is_skipped_without_a_shared_budget_pool(monkeypatch):
    monkeypatch.setattr(miit.settings, "icp_probe_enabled", True)
    assert miit._build_egress_probe(object(), {}) is None
