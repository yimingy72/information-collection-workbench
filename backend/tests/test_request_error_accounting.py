"""Independent request/error/accounting regressions: local samples and PostgreSQL only."""
import json
from contextlib import asynccontextmanager

import httpx
import pytest

from app import hunter_proxy_pool as hpp
from app.hunter import HunterError, encode_hunter_query, hunter_consumed_points, hunter_key_scope, hunter_search
from app.proxy_sources import prober, service as sources
from app.proxy_sources.base import Candidate
from app.proxy_sources.prober import ProbeResult
from test_proxy_sources_postgres import pg_repo


@pytest.mark.asyncio
@pytest.mark.parametrize("status,body,expected,reason", [
    (405, {"state": "ok"}, False, "HTTP 405"),
    (200, {"state": "ok", "data": {}}, True, ""),
    (419, {"errorCode": 301000, "message": "bannedLocation"}, False, "bannedLocation"),
    (200, {"state": "ok", "errorCode": 301000}, False, "301000"),
    (200, {"state": "ok", "errorCode": "302004"}, False, "302004"),
    (200, {"state": "mustlogin"}, False, "state=ok"),
])
async def test_tyc_probe_uses_v3_post_and_reports_request_failure(monkeypatch, caplog, status, body, expected, reason):
    calls = []
    def respond(request):
        calls.append(request)
        assert str(request.url) == "https://capi.tianyancha.com/cloud-tempest/web/searchCompanyV3"
        assert request.method == "POST"
        assert request.headers["Content-Type"] == "application/json"
        assert request.headers["Version"] == "TYC-Web"
        assert request.headers["User-Agent"] == "Mozilla/5.0"
        assert json.loads(request.content) == {"word": "小米", "key": "小米", "pageNum": "1",
            "pageSize": "1", "referer": "search", "sortType": "0"}
        return httpx.Response(status, json=body)
    monkeypatch.setattr(prober, "proxy_http_transport", lambda route: httpx.MockTransport(respond))
    assert await prober.verify_tianyancha("http://user:secret@fixture.test:8080") is expected
    assert len(calls) == 1 and "secret" not in caplog.text
    if reason:
        assert reason in caplog.text


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [405, 419, 429])
async def test_failed_business_probe_does_not_mark_a_healthy_node_dead(pg_repo, monkeypatch, status):
    calls = []
    async def icp(route):
        return 100
    def respond(request):
        calls.append(request)
        return httpx.Response(status, json={"message": "restricted"}, headers={"Retry-After": "120"})
    monkeypatch.setattr(sources, "probe_icp_proxy", icp)
    monkeypatch.setattr(prober, "proxy_http_transport", lambda route: httpx.MockTransport(respond))
    candidate = Candidate("http", "1.1.1.1", 8080)
    result = ProbeResult(candidate, stage1_ok=True, tls_ok=True, global_ok=True, region="cn",
        capabilities={"global_ok": True, "icp_ok": False, "tyc_ok": False})
    await sources.ProxySourceService(pg_repo).admit_business(result)
    saved = await pg_repo.save_verified_proxy_candidates([result.row()], "manual")
    assert len(saved) == 1 and saved[0]["status"] == "active" and saved[0]["fail_count"] == 0
    assert not saved[0]["capabilities"]["tyc_ok"] and len(calls) == 1
    assert await pg_repo.pool.fetchval("SELECT count(*) FROM proxy_dead_tombstones") == 0


@pytest.mark.asyncio
async def test_hunter_upstream_error_is_preserved_and_redacted():
    key = "private-key+/item65"
    def respond(request):
        return httpx.Response(200, json={"code": 40201, "message": "语法最大支持5个或连接符\n api-key="
            + key + " https://user:password@fixture.test/search?token=private-token"})
    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        with pytest.raises(HunterError) as caught:
            await hunter_search(client, key=key, syntax='ip.country="CN"')
    assert caught.value.code == 40201 and caught.value.consumed_points == 0
    detail = str(caught.value)
    assert "Hunter 查询失败（40201）：语法最大支持5个或连接符" in detail
    assert all(secret not in detail for secret in (key, "password", "private-token", "\n"))


@pytest.mark.parametrize("value,expected", [("消耗权益积分：10", 10), ("消耗积分: 3", 3),
    (0, 0), ("unknown", None), (None, None), (-1, None), (True, None)])
def test_consumption_needs_explicit_evidence(value, expected):
    assert hunter_consumed_points({"data": {"consume_quota": value}}) == expected


@pytest.mark.asyncio
@pytest.mark.parametrize("invalid", ["", "too_many_ors"])
async def test_invalid_query_finishes_without_http_or_reserving_points(pg_repo, monkeypatch, invalid):
    key, scope = "fixture-item65-key", hunter_key_scope("fixture-item65-key")
    await pg_repo.hunter_budget_observe(scope, 500)
    syntax = "" if invalid == "" else "||".join(f'ip.port=="{n}"' for n in range(7))
    query = await pg_repo.pool.fetchrow("INSERT INTO hunter_proxy_queries(syntax,label) VALUES($1,'fixture') RETURNING *", syntax)
    async def settings():
        return {"hunter_key": key}
    @asynccontextmanager
    async def forbidden():
        pytest.fail("invalid local input must not open an HTTP client")
        yield
    service = hpp.HunterProxyPoolService(pg_repo)
    monkeypatch.setattr(service, "settings", settings)
    monkeypatch.setattr(service, "_hunter_client", forbidden)
    with pytest.raises(hpp.HunterProxyPoolError, match="不能为空|5 个或连接符"):
        await service.fetch_query(query)
    budget = await pg_repo.pool.fetchrow("SELECT * FROM hunter_daily_budgets WHERE scope=$1", scope)
    assert budget["remaining"] == 500
    assert budget["reserved"] == budget["spent"] == budget["in_flight"] == budget["confirmed_spent"] == 0
    finished = await pg_repo.pool.fetchrow("SELECT * FROM hunter_proxy_queries WHERE id=$1", query["id"])
    assert finished["running_at"] is None and finished["last_run_at"] is not None and finished["last_error"]


def test_five_ors_are_allowed_and_banner_text_is_not_an_operator():
    five = "||".join(f'ip.port=="{n}"' for n in range(6))
    assert encode_hunter_query('protocol.banner="literal ||"&&(' + five + ')')


@pytest.mark.asyncio
@pytest.mark.parametrize("status,payload,spent,confirmed,error", [
    (200, {"code": 40201, "message": "语法最大支持5个或连接符"}, 0, 0, "40201"),
    (200, {"code": 500, "message": "partial charge", "data": {"consume_quota": "消耗权益积分：3"}}, 3, 3, "500"),
    (200, {"code": 200, "data": {"total": 0, "arr": [], "consume_quota": "消耗权益积分：3"}}, 3, 3, None),
    (429, {}, 10, 0, "429"),
])
async def test_http_failure_settles_budget_and_query_lease(pg_repo, monkeypatch, status, payload, spent, confirmed, error):
    key, scope = "fixture-item65-key", hunter_key_scope("fixture-item65-key")
    await pg_repo.hunter_budget_observe(scope, 500)
    query = await pg_repo.pool.fetchrow("""INSERT INTO hunter_proxy_queries(syntax,label,pages)
        VALUES('ip.country="CN"','fixture',2) RETURNING *""")
    calls = []
    def respond(request):
        calls.append(request)
        return httpx.Response(status, json=payload, headers={"Retry-After": "120"})
    async def settings():
        return {"hunter_key": key}
    @asynccontextmanager
    async def client():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as value:
            yield value
    service = hpp.HunterProxyPoolService(pg_repo)
    monkeypatch.setattr(service, "settings", settings)
    monkeypatch.setattr(service, "_hunter_client", client)
    if error:
        with pytest.raises(hpp.HunterProxyPoolError, match=error):
            await service.fetch_query(query, probe_inline=False, background_probe=False)
    else:
        assert (await service.fetch_query(query, probe_inline=False, background_probe=False))["records"] == 0
    assert len(calls) == 1  # No follow-up page, alternative connection or retry.
    budget = await pg_repo.pool.fetchrow("SELECT * FROM hunter_daily_budgets WHERE scope=$1", scope)
    assert budget["reserved"] == 10 and budget["in_flight"] == 0
    assert budget["spent"] == spent and budget["confirmed_spent"] == confirmed
    assert budget["remaining"] == 500 - spent
    finished = await pg_repo.pool.fetchrow("SELECT * FROM hunter_proxy_queries WHERE id=$1", query["id"])
    assert finished["running_at"] is None and finished["last_run_at"] is not None
    assert bool(finished["last_error"]) == bool(error)
    if status == 429:
        delay = await pg_repo.reserve_hunter_slot(scope, 8)
        assert 119 < delay <= 120  # Record/defer, no actual wait or second HTTP.


@pytest.mark.asyncio
async def test_refunds_and_unknown_charges_survive_concurrent_balance_refresh(pg_repo):
    scope = "hunter:fixture-item65"
    await pg_repo.hunter_budget_observe(scope, 500)
    assert await pg_repo.reserve_hunter_budget(scope, 10)
    checkpoint = await pg_repo.hunter_budget_checkpoint(scope)
    assert await pg_repo.reserve_hunter_budget(scope, 20)
    await pg_repo.settle_hunter_budget(scope, 20, consumed_points=0)
    await pg_repo.hunter_budget_observe(scope, 500, checkpoint=checkpoint)
    assert await pg_repo.hunter_budget_remaining(scope) == 490  # Only the old 10 remains pending.
    await pg_repo.settle_hunter_budget(scope, 10)  # Unknown billing stays conservative.
    checkpoint = await pg_repo.hunter_budget_checkpoint(scope)
    await pg_repo.hunter_budget_observe(scope, 500, checkpoint=checkpoint)
    row = await pg_repo.pool.fetchrow("SELECT * FROM hunter_daily_budgets WHERE scope=$1", scope)
    assert row["remaining"] == 490 and row["spent"] == 10 and row["reserved"] == 30
    assert row["confirmed_spent"] == row["in_flight"] == 0 and row["settlement_adjustment"] == -20


@pytest.mark.asyncio
async def test_migration_does_not_relabel_historical_reservations_as_real_charges(pg_repo):
    scope = "hunter:historical-fixture"
    await pg_repo.hunter_budget_observe(scope, 500)
    await pg_repo.reserve_hunter_budget(scope, 10)
    pool = pg_repo.pool
    await pool.execute("ALTER TABLE hunter_daily_budgets DROP COLUMN confirmed_spent, DROP COLUMN settlement_adjustment")
    await pool.execute("DELETE FROM schema_migrations WHERE filename='053_hunter_budget_accounting.sql'")
    before = dict(await pool.fetchrow("SELECT * FROM hunter_daily_budgets WHERE scope=$1", scope))
    await pg_repo.migrate()
    after = dict(await pool.fetchrow("SELECT * FROM hunter_daily_budgets WHERE scope=$1", scope))
    assert all(after[key] == value for key, value in before.items())
    assert after["confirmed_spent"] == after["settlement_adjustment"] == 0
    await pg_repo.migrate()
    assert await pool.fetchval("SELECT count(*) FROM schema_migrations") == 53
