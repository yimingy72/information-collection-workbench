import json
from datetime import UTC, datetime
from uuid import uuid4

import httpx
import pytest
from fastapi import HTTPException

from app import main, miit, proxy_pool
from app.icp_budget import IcpBudgetError, public_egress_ip, rate_limit_delay, stable_egress_ip, retry_after_seconds


def test_retry_after_keeps_long_upstream_cooldowns_and_rejects_nonfinite_values():
    assert retry_after_seconds('3600') == 3600
    assert miit.IcpRateLimited(3600).delay == 3600
    assert retry_after_seconds('inf') == retry_after_seconds('nan') == 8


@pytest.mark.parametrize("ip, expected", [
    ("8.8.8.8", "8.8.8.8"),
    ("2001:4860:4860:0:0:0:0:8888", "2001:4860:4860::8888"),
    ("::ffff:8.8.8.8", "8.8.8.8"),
])
def test_public_ip_normalization_merges_equivalent_addresses(ip, expected):
    assert public_egress_ip(json.dumps({"ip": ip})) == expected


@pytest.mark.parametrize("body", ["{}", "[]", "not json", '{"ip":"127.0.0.1"}', '{"ip":"10.0.0.1"}'])
def test_missing_private_or_invalid_egress_is_rejected(body):
    with pytest.raises(IcpBudgetError):
        public_egress_ip(body)


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [200, 302, 521])
async def test_detection_only_accesses_icp_api_through_authenticated_proxy(monkeypatch, status):
    created = []

    class Client:
        def __init__(self, **kwargs):
            assert kwargs["proxy"] == "socks5://user:pass@proxy.test:1080"
            assert kwargs["trust_env"] is False
            created.append(self)
        async def __aenter__(self):
            return self
        async def __aexit__(self, *args):
            pass
        async def get(self, target):
            assert target == proxy_pool.ICP_PROBE_URL
            return httpx.Response(status, text="<script>document.cookie='防护验证'</script>创宇盾", request=httpx.Request("GET", target))

    monkeypatch.setattr(proxy_pool.httpx, "AsyncClient", Client)
    assert await proxy_pool.probe_icp_proxy("socks5://user:pass@proxy.test:1080") >= 0
    assert len(created) == 1


@pytest.mark.asyncio
async def test_rotating_egress_is_rejected():
    replies = iter(["8.8.8.8", "1.1.1.1"])
    async def sample():
        return json.dumps({"ip": next(replies)})
    with pytest.raises(IcpBudgetError, match="不稳定"):
        await stable_egress_ip(sample)


@pytest.mark.asyncio
@pytest.mark.parametrize("fails", [False, True])
async def test_manual_detection_persists_icp_latency_or_disables_failed_proxy(monkeypatch, fails):
    from contextlib import asynccontextmanager
    @asynccontextmanager
    async def http_budget(method, url):
        assert method == 'GET' and url == proxy_pool.ICP_PROBE_URL
        yield
    revision = datetime.now(UTC)
    updates = []
    class Repo:
        pool = object()
        async def get_manual_proxy(self, proxy_id):
            return {"scheme": "http", "host": "proxy.test", "port": 8080}
        async def set_manual_proxy_result(self, proxy_id, **kwargs):
            updates.append(kwargs)
            return {"updated_at": revision}
    class Limiter:
        def __init__(self, pool):
            pass
        async def check_global(self):
            pass
        async def run(self, ip, operation):
            assert ip.startswith("proxy:")
            return await operation()
    async def probe(*args):
        if fails:
            raise IcpBudgetError("工信部无法连接")
        return 123
    monkeypatch.setattr(main, "repo", Repo())
    monkeypatch.setattr(main, "SharedIcpLimiter", Limiter)
    monkeypatch.setattr(main, "probe_icp_proxy", probe)
    monkeypatch.setattr(main, "icp_http_request", http_budget)
    if fails:
        with pytest.raises(HTTPException):
            await main.test_manual_proxy(uuid4())
        assert updates[-1]["enabled"] is False and updates[-1]["status"] == "error"
    else:
        result = await main.test_manual_proxy(uuid4())
        assert result.latency_ms == 123
        assert result.target == proxy_pool.ICP_PROBE_URL
        assert updates[-1].get("egress_ip") is None
    assert updates[-1]["expected_updated_at"] == revision


@pytest.mark.asyncio
async def test_shared_json_429_reaches_backend_without_proxy_rotation():
    class Client:
        async def get(self, *args, **kwargs):
            return httpx.Response(200, json={"code": 429, "retry_after": 123})
    with pytest.raises(miit.IcpRateLimited) as error:
        await miit._fetch_page(Client(), "测试企业", 1)
    assert error.value.delay == 123
    assert rate_limit_delay({"code": 122, "error": "HTTP 429；retry_after=90"}) == 90


@pytest.mark.asyncio
@pytest.mark.parametrize('status', [403, 407, 429, 500, 521])
async def test_icp_probe_rejects_limits_proxy_auth_and_actual_errors(monkeypatch, status):
    calls = []
    client_type = httpx.AsyncClient
    def factory(**kwargs):
        assert kwargs['proxy'] == 'socks5://proxy.test:1080'
        def respond(request):
            calls.append(str(request.url))
            return httpx.Response(status, headers={'Retry-After':'60'}, text='request rejected')
        return client_type(transport=httpx.MockTransport(respond))
    monkeypatch.setattr(proxy_pool.httpx, 'AsyncClient', factory)
    expected = proxy_pool.IcpSharedRateLimited if status == 429 else proxy_pool.ProxyPoolError
    with pytest.raises(expected):
        await proxy_pool.probe_icp_proxy('socks5://proxy.test:1080')
    assert calls == [proxy_pool.ICP_PROBE_URL]


@pytest.mark.asyncio
@pytest.mark.parametrize('limited_at', ['page', 'http', 'probe'])
async def test_global_cooldown_only_disables_entry_that_received_actual_429(monkeypatch, limited_at):
    from contextlib import asynccontextmanager
    @asynccontextmanager
    async def http_budget(*args):
        if limited_at == 'http':
            raise proxy_pool.IcpSharedRateLimited(60)
        yield
    revision = datetime.now(UTC)
    updates = []
    class Repo:
        pool = object()
        async def get_manual_proxy(self, proxy_id):
            return {'scheme':'http','host':'proxy.test','port':80,'enabled':True,'status':'ready','latency_ms':10}
        async def set_manual_proxy_result(self, proxy_id, **values):
            updates.append(values)
            return {'updated_at':revision}
    class Limiter:
        def __init__(self,pool):
            pass
        async def check_global(self):
            pass
        async def run(self,scope,operation):
            if limited_at != 'page':
                return await operation()
            raise proxy_pool.IcpSharedRateLimited(60)
        async def cooldown(self,*args):
            pass
    async def probe(*args):
        raise proxy_pool.IcpSharedRateLimited(60)
    monkeypatch.setattr(main,'repo',Repo())
    monkeypatch.setattr(main,'SharedIcpLimiter',Limiter)
    monkeypatch.setattr(main,'probe_icp_proxy',probe)
    monkeypatch.setattr(main,'icp_http_request',http_budget)
    with pytest.raises(HTTPException) as error:
        await main.test_manual_proxy(uuid4())
    assert error.value.status_code == 429
    assert updates[-1]['enabled'] is (limited_at != 'probe')
    assert updates[-1]['status'] == ('error' if limited_at == 'probe' else 'ready')


@pytest.mark.asyncio
async def test_homepage_probe_cannot_undo_active_business_quarantine(monkeypatch):
    updates = []
    revision = datetime.now(UTC)
    class Repo:
        pool = object()
        async def get_manual_proxy(self, proxy_id):
            return {'scheme':'socks5','host':'proxy.test','port':1080,'enabled':False,'status':'error'}
        async def set_manual_proxy_result(self, proxy_id, **values):
            updates.append(values)
            return {'updated_at': revision}
    class Limiter:
        def __init__(self, pool):
            pass
        async def check_global(self):
            pass
        async def run(self, scope, operation):
            raise main.IcpProxyCooling(1800)
    async def forbidden(*args):
        pytest.fail('business-quarantined entry must not issue a homepage request')
    monkeypatch.setattr(main, 'repo', Repo())
    monkeypatch.setattr(main, 'SharedIcpLimiter', Limiter)
    monkeypatch.setattr(main, 'probe_icp_proxy', forbidden)
    with pytest.raises(HTTPException) as error:
        await main.test_manual_proxy(uuid4())
    assert error.value.status_code == 409
    assert updates[-1]['enabled'] is False and updates[-1]['status'] == 'error'
