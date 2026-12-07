from datetime import datetime, timezone, timedelta
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from test_ymicp_budget_adapter import adapter

from app import main, worker
from app.models import PipelineProgress
from app.routes_overview import build_progress
from app.scan_telemetry import incomplete_warnings

NOW = datetime.now(timezone.utc)
POOL = dict(total=40, routable=38, ready=30, cooling=3, probing=5, dead=2, disabled=0,
            cn_ready=0, global_ready=0, active_lanes=7, global_cooldown_until=None, last_probe_at=None)
COUNTS = dict(running=1, queued=0, succeeded_today=2, partial_today=1, failed_today=0,
              total_companies_verified=1280, total_subdomains_discovered=10000)


def run(kind="collection", status="running"):
    return dict(id=uuid4(), status=status, keyword="fixture", domains=["example.test"], providers=["tianyancha"],
                created_at=NOW, started_at=NOW, finished_at=NOW if status != "running" else None,
                options={}, progress=0, warnings=[])


@pytest.mark.parametrize("kind", ["collection", "subdomain"])
@pytest.mark.asyncio
async def test_progress_contract_unknown_totals_and_safe_errors(kind, monkeypatch):
    row = run(kind)

    class Repo:
        async def scan_progress_data(self, identifier, requested_kind):
            assert requested_kind == kind
            if identifier != row["id"]:
                return None
            return row, [], {}, POOL

    monkeypatch.setattr(main, "repo", Repo())
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url="http://test") as client:
        result = await client.get(f"/api/v1/{'collection' if kind == 'collection' else 'subdomain'}-runs/{row['id']}/progress")
        assert result.status_code == 200
        progress = PipelineProgress.model_validate(result.json())
        assert not progress.completeness.complete
        assert not progress.producer_sealed
        assert progress.pool.active_lanes == 7
        unknown = next(item for item in progress.stages if item.id == ("investment" if kind == "collection" else "dns"))
        assert unknown.total is None and not unknown.total_known
        missing = await client.get(f"/api/v1/{kind}-runs/{uuid4()}/progress")
        assert missing.status_code == 404 and missing.json()["error"]["code"] == "RUN_NOT_FOUND"
        malformed = await client.get(f"/api/v1/{kind}-runs/secret-value/progress")
        assert malformed.status_code == 422
        assert "secret-value" not in malformed.text


@pytest.mark.asyncio
async def test_overview_and_proxy_settings_get_are_read_only_and_secret_free(monkeypatch):
    row = run()

    class Repo:
        async def scan_overview_data(self):
            return COUNTS, [{**row, "kind": "collection", "title": "fixture", "total": None, "phase": "icp"}], POOL

        async def get_proxy_pool_settings(self):
            return {"hunter_key": "private-key-fixture", "fetch_interval_seconds": 86400}

    monkeypatch.setattr(main, "repo", Repo())
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url="http://test") as client:
        overview = await client.get("/api/v1/overview")
        assert overview.status_code == 200
        assert overview.json()["runs"] == COUNTS
        assert overview.json()["schema_version"] == 1
        assert overview.json()["active_runs"][0]["total"] is None
        settings = await client.get("/api/v1/proxy-pool/settings")
        assert settings.status_code == 200 and settings.json()["has_hunter_key"]
        assert "private-key-fixture" not in settings.text + overview.text


def test_settings_proxy_summary_merges_manual_and_active_persisted_pool():
    from proxy_helpers import proxy_config
    config = proxy_config(2)
    for row in config["manual_proxies"]:
        row.update(id=uuid4(), created_at=NOW, updated_at=NOW)
    config["proxy_pool_nodes"] = [
        {"url": "http://proxy0.test:8080", "status": "active"},
        {"url": "http://managed.test:8080", "status": "active"},
        {"url": "http://dead.test:8080", "status": "dead"},
    ]
    result = main.settings_view(config)
    assert result.proxy_summary == dict(manual_enabled=2, manual_routable=2, pool_active=2,
                                        total_routable=3, cn_routable=0, global_routable=0)


def test_structured_completeness_never_depends_on_chinese_warning_text():
    assert incomplete_warnings([{"complete": False, "reason": "quota_remaining_pages"}]) == 1
    assert incomplete_warnings([{"complete": True, "reason": "skipped_not_configured"}]) == 0
    assert incomplete_warnings(["source quota exhausted", "[结果不完整] missing DNS"]) == 2
    row = run(status="succeeded")
    row['started_at'] = NOW - timedelta(seconds=60)
    progress = build_progress(row, "collection", [], dict(total=2, pending=1, failed=1), POOL)
    assert not progress.completeness.complete
    assert progress.completeness.pending_items == 1 and progress.completeness.incomplete_items == 1
    assert all(stage.elapsed_ms == 0 for stage in progress.stages)
    assert next(stage for stage in progress.stages if stage.id == 'investment').total is None
    assert next(stage for stage in progress.stages if stage.id == 'icp').status == 'incomplete'


@pytest.mark.asyncio
async def test_worker_checks_persistent_incompleteness_even_without_error_text():
    class Repo:
        async def scan_incomplete_count(self, _):
            return 2
    errors = []
    await worker._check_collection_complete(Repo(), uuid4(), errors)
    assert errors and "2" in errors[0]


def test_048_migration_is_additive_and_parses():
    parse_sql = pytest.importorskip('pglast').parse_sql
    source = (Path(__file__).parents[1] / "migrations/048_scan_telemetry.sql").read_text()
    assert len(parse_sql(source)) == 7
    assert "DROP TABLE" not in source


@pytest.mark.asyncio
async def test_telemetry_queries_against_fully_migrated_postgres(adapter):
    from test_infinite_timestamps import schema, MIGRATIONS
    from app.repository import Repository
    from app.models import CollectionRequest
    async with schema(migrated=True) as pool:
        # Query SQL directly; this fixture intentionally uses raw JSON codecs.
        repo = Repository(pool, MIGRATIONS)
        run_id = await repo.create_run(CollectionRequest(keyword="fixture company").model_dump(mode="json"))
        await repo.record_scan_work(run_id, "collection", "investment", "page1", "running")
        await repo.record_scan_work(run_id, "collection", "investment", "page1", "succeeded")
        await repo.record_scan_work(run_id, "collection", "investment", "page1", "running")
        await repo.record_scan_work(run_id, "collection", "investment", "page1", "succeeded")
        work = await repo.scan_work_counts(run_id, "collection")
        assert work[0]["completed"] == work[0]["discovered"] == 1
        assert await repo.scan_incomplete_count(run_id) == 0
        _, _, counts, pool_health = await repo.scan_progress_data(run_id, "collection")
        assert counts["persisted"] == 0 and pool_health["active_lanes"] == 0
        totals, rows, health = await repo.scan_overview_data()
        assert totals["queued"] == 1 and rows[0]["id"] == run_id
        assert health["routable"] == 0
        # YMICP must recognize active persisted entrances, but not a pending
        # pool row or an untested manual entrance. No upstream calls occur.
        from types import SimpleNamespace
        from app.icp_budget import IcpBudgetError
        request = SimpleNamespace(app={"icp_budget_pool": pool})
        proxy = 'http://managed.fixture.test:8080'
        managed = await pool.fetchval("INSERT INTO proxy_pool_nodes(url,scheme,source,status) VALUES($1,'http','manual','active') RETURNING id", proxy)
        assert await adapter.configured_proxy(request, proxy) == managed
        await pool.execute("UPDATE proxy_pool_nodes SET status='probing' WHERE id=$1", managed)
        with pytest.raises(IcpBudgetError):
            await adapter.configured_proxy(request, proxy)
        manual = await repo.create_manual_proxy(scheme='http', host='manual.fixture.test', port=8080, username='', password='', enabled=True)
        with pytest.raises(IcpBudgetError):
            await adapter.configured_proxy(request, 'http://manual.fixture.test:8080')
        await repo.record_manual_proxy_probe(manual['id'], success=True)
        await repo.record_manual_proxy_probe(manual['id'], success=False)
        assert await adapter.configured_proxy(request, 'http://manual.fixture.test:8080') == manual['id']
        await repo.delete_runs([run_id])
        assert await repo.scan_work_counts(run_id, "collection") == []
