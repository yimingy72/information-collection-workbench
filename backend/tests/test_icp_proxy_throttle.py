import asyncio
from types import SimpleNamespace
from uuid import uuid4

import pytest

from app import miit
from proxy_helpers import proxy_config


@pytest.fixture
def virtual_time(monkeypatch):
    clock = SimpleNamespace(now=100.0, waits=[])

    async def sleep(seconds):
        clock.waits.append(seconds)
        clock.now += seconds

    monkeypatch.setattr(miit.asyncio, "get_running_loop", lambda: SimpleNamespace(time=lambda: clock.now))
    monkeypatch.setattr(miit.asyncio, "sleep", sleep)
    return clock


@pytest.mark.asyncio
async def test_duplicate_proxy_slots_and_authentication_resets_share_original_budget(virtual_time):
    scheduler = miit._IcpProxyPoolScheduler(
        ["http://same.test:8080", "http://same.test:8080", "socks5://other.test:1080"],
        5, pause_seconds=8, min_interval_seconds=0.4,
    )
    _, other, _ = await scheduler.acquire(2)
    starts = []
    for number in range(5):
        route, index, generation = await scheduler.acquire(number % 2)
        starts.append(virtual_time.now)
        await scheduler.release(index)
        await scheduler.rotate(index, generation)

    # A different entry can continue while the first entry exhausts its window.
    await scheduler.release(other)
    _, index, _ = await scheduler.acquire(2)
    assert virtual_time.now == pytest.approx(101.6)
    other = index

    _, index, _ = await scheduler.acquire(1)
    starts.append(virtual_time.now)
    await scheduler.release(index)
    await scheduler.release(other)
    assert starts == pytest.approx([100, 100.4, 100.8, 101.2, 101.6, 108])


@pytest.mark.asyncio
async def test_waf_cooldown_survives_new_authentication_on_same_proxy(virtual_time):
    scheduler = miit._IcpProxyPoolScheduler(
        ["http://same.test:8080", "http://same.test:8080", "http://other.test:8080"],
        5, pause_seconds=8, min_interval_seconds=0.4,
    )
    _, index, generation = await scheduler.acquire(0)
    await scheduler.release(index)
    await scheduler.rotate(index, generation, cooldown_seconds=8)
    await scheduler.rotate(1, 0)

    _, other, _ = await scheduler.acquire(2)
    assert virtual_time.now == 100
    _, index, _ = await scheduler.acquire(1)
    assert virtual_time.now == 108
    await scheduler.release(index)
    await scheduler.release(other)


@pytest.mark.asyncio
async def test_network_time_already_spent_is_not_added_to_minimum_interval(virtual_time):
    scheduler = miit._IcpProxyPoolScheduler(
        ["http://proxy.test:8080"], 5, pause_seconds=8, min_interval_seconds=0.4,
    )
    _, index, _ = await scheduler.acquire()
    await scheduler.release(index)
    _, index, _ = await scheduler.acquire()
    assert virtual_time.now == pytest.approx(100.4)
    await scheduler.release(index)

    virtual_time.now += 1
    _, index, _ = await scheduler.acquire()
    await scheduler.release(index)
    assert virtual_time.now == pytest.approx(101.4)
    assert virtual_time.waits == pytest.approx([0.4])


@pytest.mark.asyncio
async def test_waf_retry_exhaustion_still_cools_proxy_before_next_company(monkeypatch):
    starts = []

    class Repo:
        async def get_runtime_config(self):
            return proxy_config(1)

    async def fetch(client, name, page, **kwargs):
        starts.append(miit.asyncio.get_running_loop().time())
        if name == "A":
            raise miit.IcpPageError("当前访问已被创宇盾拦截")
        return {"rows": [], "pages": 1, "total": 0}

    monkeypatch.setattr(miit, "_fetch_page", fetch)
    monkeypatch.setattr(miit, "ICP_PROXY_WAF_RETRIES", 0)
    monkeypatch.setattr(miit, "ICP_COMPANY_MAX_ATTEMPTS", 1)
    monkeypatch.setattr(miit.settings, "icp_batch_pause_seconds", 0.02)
    monkeypatch.setattr(miit.settings, "icp_proxy_request_gap_seconds", 0)
    errors = await miit.collect_icp(Repo(), uuid4(), ["A", "B"])
    assert len(errors) == 1 and "创宇盾" in errors[0]
    assert len(starts) == 2 and starts[1] - starts[0] >= 0.02


@pytest.mark.asyncio
async def test_independent_tasks_can_reach_separate_proxy_nodes_concurrently(monkeypatch):
    started = []
    both = asyncio.Event()
    class Repo:
        def __init__(self, host):
            self.host = host
        async def get_runtime_config(self):
            config = proxy_config(1)
            config["manual_proxies"][0]["host"] = self.host
            return config
    async def fetch(client, name, page, **kwargs):
        started.append(kwargs["route_proxy"])
        if len(started) == 2:
            both.set()
        await asyncio.wait_for(both.wait(), 1)
        return {"rows": [], "pages": 1, "total": 0}
    monkeypatch.setattr(miit, "_fetch_page", fetch)
    results = await asyncio.gather(
        miit.collect_icp(Repo("first.test"), uuid4(), ["A"]),
        miit.collect_icp(Repo("second.test"), uuid4(), ["B"]),
    )
    assert results == [[], []]
    assert set(started) == {"http://first.test:8080", "http://second.test:8080"}
