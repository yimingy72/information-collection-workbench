"""Connection-check attribution on a loopback HTTP service; no upstream traffic."""
import json
import socket
import traceback
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from ipaddress import ip_address
from urllib.parse import urlsplit
from uuid import uuid4

from aiohttp import web
from fastapi import HTTPException
import pytest

from app import main
from app.providers.tianyancha import AnonymousTianyancha, SEARCH_URL
from app.proxy_pool import ProxyPoolError, require_proxy_urls
from app.proxy_sources import prober, service
from app.proxy_sources.base import Candidate
from test_proxy_sources_postgres import pg_repo


@pytest.fixture(autouse=True)
def loopback_only(monkeypatch):
    connect = socket.socket.connect

    def guarded(sock, address):
        if sock.family in {socket.AF_INET, socket.AF_INET6}:
            assert ip_address(address[0]).is_loopback, "external connections are forbidden"
        return connect(sock, address)

    def no_dns(*args, **kwargs):
        pytest.fail("these checks must not resolve external hosts")

    monkeypatch.setattr(socket.socket, "connect", guarded)
    monkeypatch.setattr(socket, "getaddrinfo", no_dns)


@asynccontextmanager
async def local_http(status, payload, headers=None):
    seen = []

    async def respond(request):
        seen.append((request.method, request.raw_path, dict(request.headers), await request.read()))
        return web.json_response(payload, status=status, headers=headers)

    app = web.Application()
    app.router.add_route("*", "/{path:.*}", respond)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    try:
        yield f"http://127.0.0.1:{runner.addresses[0][1]}", seen
    finally:
        await runner.cleanup()


@pytest.mark.asyncio
async def test_normal_authorized_request_retains_v3_post_contract():
    payload = {"state": "ok", "data": {"companyList": [{"id": "1", "name": "授权业务样本"}]}}
    async with local_http(200, payload) as (route, seen):
        provider = AnonymousTianyancha("http://business.invalid", proxy=route)
        try:
            company, _ = await provider.search("授权业务样本")
            assert company.external_id == "1"
        finally:
            await provider.close()
    assert len(seen) == 1
    method, target, headers, body = seen[0]
    assert method == "POST" and urlsplit(target).path == SEARCH_URL
    assert headers["Version"] == "TYC-Web"
    assert json.loads(body)["key"] == "授权业务样本"


@pytest.mark.asyncio
@pytest.mark.parametrize("status,payload,available,diagnostic", [
    (405, {"message": "reflected-secret"}, None, "请求方法或端点配置错误"),
    (419, {"message": "bannedLocation reflected-secret"}, False, "地域受限"),
    (429, {"message": "reflected-secret"}, None, "上游限流"),
    (200, {"state": "ok"}, None, "缺少成功业务证据"),
    (200, {"state": "error", "errorCode": 302004}, False, "登录限制"),
    (302, {}, None, "HTTP 302"),
])
async def test_capability_check_stops_with_evidence_not_connection_failure(
    monkeypatch, caplog, status, payload, available, diagnostic,
):
    # This server acts as the configured HTTP proxy and never forwards requests.
    monkeypatch.setattr(prober, "TYC_PROBE_URL", "http://capability.invalid/cloud-tempest/web/searchCompanyV4")
    async with local_http(status, payload, {"Retry-After": "120", "Location": "http://unvisited.invalid/"}) as (route, seen):
        with pytest.raises(prober.TianyanchaCapabilityError) as caught:
            await prober.verify_tianyancha(route)
    error = caught.value
    assert error.available is available and error.http_status == status
    assert diagnostic in str(error) and "已停止" in str(error)
    assert "reflected-secret" not in str(error) + caplog.text
    assert len(seen) == 1 and seen[0][0] == "GET"
    assert "searchCompanyV4" in seen[0][1]  # no POST, V3 fallback, redirect or exit change
    assert error.retry_after == (120 if status == 429 else None)


@pytest.mark.asyncio
async def test_legacy_success_still_requires_existing_business_evidence(monkeypatch):
    monkeypatch.setattr(prober, "TYC_PROBE_URL", "http://capability.invalid/cloud-tempest/web/searchCompanyV4")
    async with local_http(200, {"state": "ok", "data": {"companyList": []}}) as (route, seen):
        assert await prober.verify_tianyancha(route) is True
    assert len(seen) == 1 and seen[0][0] == "GET"


@pytest.mark.asyncio
async def test_configuration_exception_stays_unknown_and_cannot_leak_into_traceback(monkeypatch, caplog):
    def invalid_config(route):
        raise ValueError("private-proxy-password")

    monkeypatch.setattr(prober, "proxy_http_transport", invalid_config)
    with pytest.raises(prober.TianyanchaCapabilityError) as caught:
        await prober.verify_tianyancha("http://configured.invalid:8080")
    assert caught.value.available is None and "ValueError" in str(caught.value)
    assert "private-proxy-password" not in "".join(traceback.format_exception(caught.value)) + caplog.text


class ManualRepo:
    pool = object()

    def __init__(self, route):
        parts = urlsplit(route)
        self.row = {"id": uuid4(), "scheme": "http", "host": parts.hostname, "port": parts.port,
                    "username": "", "password": "", "enabled": True, "status": "ok",
                    "failure_count": 0, "tyc_ok": True, "tyc_checked_at": datetime.now(timezone.utc),
                    "updated_at": datetime.now(timezone.utc), "last_error": ""}
        self.outcomes = []
        self.capability_results = []

    async def get_manual_proxy(self, proxy_id):
        return dict(self.row)

    async def cleanup_proxy_source_runs(self):
        pass

    async def delete_dead_proxy_pool_nodes(self, days):
        return 0

    async def set_manual_proxy_result(self, proxy_id, **values):
        self.row["status"] = values["status"]
        return dict(self.row)

    async def record_manual_proxy_probe(self, proxy_id, **values):
        self.outcomes.append(values)
        self.row["status"] = "ok"
        return dict(self.row)

    async def set_manual_proxy_tyc_result(self, proxy_id, success, revision, *, error=""):
        assert revision == self.row["updated_at"]
        self.capability_results.append(success)
        self.row.update(tyc_ok=success is True, tyc_checked_at=datetime.now(timezone.utc) if success is not None else None,
                        last_error=error)


@pytest.mark.asyncio
@pytest.mark.parametrize("status,expected", [(405, None), (419, False), (429, None)])
async def test_manual_validation_persists_unknown_or_denial_without_proxy_failure(monkeypatch, status, expected):
    monkeypatch.setattr(prober, "TYC_PROBE_URL", "http://capability.invalid/cloud-tempest/web/searchCompanyV4")

    class IcpStub:
        def __init__(self, pool):
            pass

        async def check_global(self):
            pass

        async def run(self, scope, operation):
            return 12  # Existing ICP outcome, with no ICP/network operation in this test.

    monkeypatch.setattr(main, "SharedIcpLimiter", IcpStub)
    async with local_http(status, {}, {"Retry-After": "120"}) as (route, seen):
        repo = ManualRepo(route)
        monkeypatch.setattr(main, "repo", repo)
        with pytest.raises(HTTPException) as caught:
            await main.test_manual_proxy(repo.row["id"])
    assert caught.value.status_code == (429 if status == 429 else 502)
    assert repo.capability_results == [expected]
    assert not repo.row["tyc_ok"] and bool(repo.row["tyc_checked_at"]) is (expected is not None)
    assert repo.row["enabled"] and repo.row["status"] == "ok" and repo.row["failure_count"] == 0
    assert len(repo.outcomes) == 1 and repo.outcomes[0]["success"] is True
    assert len(seen) == 1
    if status == 429:
        assert float(caught.value.headers["Retry-After"]) == 120
    with pytest.raises(ProxyPoolError):
        require_proxy_urls({"manual_proxies": [repo.row]}, capability="tyc_ok")


@pytest.mark.asyncio
@pytest.mark.parametrize("status,expected", [(405, None), (419, False), (429, None)])
async def test_background_validation_stops_and_does_not_restart_or_try_other_entries(monkeypatch, status, expected):
    monkeypatch.setattr(prober, "TYC_PROBE_URL", "http://capability.invalid/cloud-tempest/web/searchCompanyV4")
    async with local_http(status, {}, {"Retry-After": "120"}) as (route, seen):
        repo = ManualRepo(route)
        repo.row.update(tyc_checked_at=None, tyc_ok=False)
        second = {**repo.row, "id": uuid4(), "host": "unvisited.invalid"}

        async def config():
            return {"manual_proxies": [repo.row, second]}

        repo.get_runtime_config = config
        # The service must stop before sourcing, probing or paid source settings.
        checker = service.ProxySourceService(repo)
        await checker.tick()
        await checker.tick()
    assert len(seen) == 1 and repo.capability_results == [expected]
    assert str(status) in repo.row["last_error"] and not repo.row["tyc_ok"]
    assert not second["tyc_ok"] and second["tyc_checked_at"] is None


@pytest.mark.asyncio
async def test_failed_pool_connection_recheck_revokes_old_tyc_proof_and_stops(monkeypatch):
    monkeypatch.setattr(prober, "TYC_PROBE_URL", "http://capability.invalid/cloud-tempest/web/searchCompanyV4")
    node_id, failures = uuid4(), []

    class Repo:
        pool = object()

        async def proxy_candidate_id(self, endpoint):
            return node_id

        async def set_proxy_pool_tyc_failure(self, proxy_id, *, error):
            failures.append((proxy_id, error))

    class IcpStub:
        def __init__(self, pool):
            pass

        async def run(self, scope, operation):
            return 12  # No ICP operation or traffic in this regression.

    monkeypatch.setattr(service, "SharedIcpLimiter", IcpStub)
    async with local_http(405, {}) as (route, seen):
        parts = urlsplit(route)
        candidate = Candidate("http", parts.hostname, parts.port, route)
        result = prober.ProbeResult(candidate, global_ok=True, region="cn",
                                    capabilities={"global_ok": True, "icp_ok": False, "tyc_ok": True})
        with pytest.raises(prober.TianyanchaCapabilityError):
            await service.ProxySourceService(Repo()).admit_business(result)
    assert len(seen) == 1 and len(failures) == 1 and failures[0][0] == node_id
    assert "能力未知" in failures[0][1] and "405" in failures[0][1]
    assert result.global_ok and result.capabilities == {"global_ok": True, "icp_ok": True, "tyc_ok": False}


@pytest.mark.asyncio
async def test_unknown_persistence_and_revision_guard_on_isolated_database(pg_repo):
    row = await pg_repo.create_manual_proxy(scheme="http", host="fixture.invalid", port=8080,
                                           username="", password="", enabled=True)
    await pg_repo.set_manual_proxy_tyc_result(row["id"], True, row["updated_at"])
    await pg_repo.set_manual_proxy_tyc_result(row["id"], None, row["updated_at"], error="天眼查能力未知：HTTP 405")
    saved = await pg_repo.get_manual_proxy(row["id"])
    assert not saved["tyc_ok"] and saved["tyc_checked_at"] is None and "405" in saved["last_error"]
    assert saved["enabled"] and saved["failure_count"] == 0 and saved["status"] == row["status"]
    updated = await pg_repo.update_manual_proxy(row["id"], scheme="http", host="changed.invalid", port=8080,
                                               username="", password="", enabled=True)
    await pg_repo.set_manual_proxy_tyc_result(row["id"], True, row["updated_at"])
    saved = await pg_repo.get_manual_proxy(row["id"])
    assert not saved["tyc_ok"] and saved["updated_at"] == updated["updated_at"]
    node_id = uuid4()
    await pg_repo.pool.execute("""INSERT INTO proxy_pool_nodes(id,url,scheme,endpoint_key,source,status,approved,capabilities)
        VALUES($1,'http://127.0.0.1:8080','http','http://127.0.0.1:8080','manual','active',true,
               '{"global_ok":true,"icp_ok":true,"tyc_ok":true}')""", node_id)
    await pg_repo.set_proxy_pool_tyc_failure(node_id, error="天眼查能力未知：HTTP 405")
    node = await pg_repo.get_proxy_pool_node(node_id)
    assert node["capabilities"] == {"global_ok": True, "icp_ok": True, "tyc_ok": False}
    assert node["status"] == "active" and node["approved"] and node["fail_count"] == 0
    assert "能力未知" in node["last_error"]
