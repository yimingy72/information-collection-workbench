"""Cross-process and fallback contracts for the Tianyancha investment budget."""
from __future__ import annotations

import asyncio
import logging
import os
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

import asyncpg
import pytest
import pytest_asyncio

import app.providers.tianyancha as tianyancha
from app.providers.tianyancha import SharedInvestmentBudget, investment_scope

MIGRATION = (
    Path(__file__).parents[1] / "migrations/045_provider_rate_windows.sql"
)
ROUTE = "http://user:secret@egress.test:8080"


class FakeClock:
    def __init__(self, start: float = 1000.0) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now


def install_fake_clock(monkeypatch, start: float = 1000.0) -> tuple[FakeClock, list[float]]:
    clock = FakeClock(start)
    sleeps: list[float] = []

    async def fake_sleep(seconds: float) -> None:
        sleeps.append(seconds)
        clock.now += seconds

    monkeypatch.setattr(tianyancha, "_invest_clock", clock)
    monkeypatch.setattr(tianyancha, "_invest_sleep", fake_sleep)
    return clock, sleeps


@pytest.fixture(autouse=True)
def _reset_budget():
    tianyancha.configure_investment_budget(None)
    tianyancha.reset_investment_budget()
    yield
    tianyancha.configure_investment_budget(None)
    tianyancha.reset_investment_budget()


@pytest_asyncio.fixture
async def budget_database():
    url = os.getenv("WORKBENCH_TEST_DATABASE_URL", "")
    if not url:
        pytest.skip("set WORKBENCH_TEST_DATABASE_URL to an isolated *_test database")
    assert urlsplit(url).path.endswith("_test"), "refusing to modify a non-test database"
    schema = f"invest_budget_test_{uuid4().hex}"
    admin = await asyncpg.connect(url)
    await admin.execute(f'CREATE SCHEMA "{schema}"')
    pool = await asyncpg.create_pool(
        url, min_size=1, max_size=8, server_settings={"search_path": schema}
    )
    try:
        await pool.execute(MIGRATION.read_text())
        yield pool, url, schema
    finally:
        await pool.close()
        await admin.execute(f'DROP SCHEMA "{schema}" CASCADE')
        await admin.close()


def test_scope_hashes_the_proxy_instead_of_storing_it():
    scope = investment_scope("http://user:secret@egress.test:8080")
    assert scope.startswith("tianyancha:invest:")
    assert "secret" not in scope and "user" not in scope and "egress.test" not in scope
    assert scope == investment_scope("http://user:secret@egress.test:8080")
    assert scope != investment_scope("http://user:secret@other.test:8080")


def test_migration_parses_with_pglast():
    pglast = pytest.importorskip("pglast")
    assert len(pglast.parse_sql(MIGRATION.read_text())) == 4


@pytest.mark.asyncio
async def test_two_limiter_instances_share_one_fixed_window(budget_database):
    pool, url, schema = budget_database
    other_pool = await asyncpg.create_pool(
        url, min_size=1, max_size=8, server_settings={"search_path": schema}
    )
    api = SharedInvestmentBudget(pool)
    worker = SharedInvestmentBudget(other_pool)
    limit = 30
    try:
        results = await asyncio.gather(*(
            (api if index % 2 == 0 else worker).claim(ROUTE, limit=limit)
            for index in range(50)
        ))
        granted = [result for result in results if result[0]]
        denied = [result for result in results if not result[0]]
        assert len(granted) == limit
        assert len(denied) == 20
        assert all(wait > 0 for _, wait in denied)
        used = await pool.fetchval(
            "SELECT used FROM provider_rate_windows WHERE scope=$1", investment_scope(ROUTE)
        )
        assert used == limit
        stored = await pool.fetchval("SELECT scope FROM provider_rate_windows")
        assert "secret" not in stored and "egress.test" not in stored
        granted, wait = await api.claim(ROUTE, limit=limit)
        assert not granted and 0 < wait <= 60
    finally:
        await other_pool.close()


@pytest.mark.asyncio
async def test_expired_fixed_window_resets_the_counter(budget_database):
    pool, _, _ = budget_database
    limiter = SharedInvestmentBudget(pool)
    await pool.execute(
        """INSERT INTO provider_rate_windows(scope, window_start, used, updated_at)
           VALUES($1, clock_timestamp() - interval '61 seconds', 30,
                  clock_timestamp() - interval '61 seconds')""",
        investment_scope(ROUTE),
    )
    granted, wait = await limiter.claim(ROUTE, limit=30)
    assert granted and wait == 0
    assert await pool.fetchval(
        "SELECT used FROM provider_rate_windows WHERE scope=$1", investment_scope(ROUTE)
    ) == 1


@pytest.mark.asyncio
async def test_cleanup_removes_only_stale_windows(budget_database):
    pool, _, _ = budget_database
    await pool.execute(
        """INSERT INTO provider_rate_windows(scope, window_start, used, updated_at)
           VALUES('tianyancha:invest:stale', clock_timestamp() - interval '20 minutes', 5,
                  clock_timestamp() - interval '20 minutes')
           ON CONFLICT (scope) DO NOTHING"""
    )
    await pool.execute(
        """INSERT INTO provider_rate_windows(scope, window_start, used)
           VALUES('tianyancha:invest:fresh', clock_timestamp(), 1)"""
    )
    removed = await pool.fetchval("SELECT cleanup_provider_rate_windows($1)", 600.0)
    assert removed == 1
    assert await pool.fetchval("SELECT count(*) FROM provider_rate_windows") == 1


class BrokenPool:
    async def fetchrow(self, *args, **kwargs):
        raise OSError("database offline")


@pytest.mark.asyncio
async def test_database_failure_falls_back_to_process_budget(monkeypatch, caplog):
    _, sleeps = install_fake_clock(monkeypatch)
    tianyancha.configure_investment_budget(BrokenPool())
    with caplog.at_level(logging.WARNING, logger="app.providers.tianyancha"):
        await tianyancha.reserve_investment_slot(ROUTE, limit=2)
        await tianyancha.reserve_investment_slot(ROUTE, limit=2)
        await tianyancha.reserve_investment_slot(ROUTE, limit=2)
    assert sleeps and sum(sleeps) >= 59.9
    assert "回退到进程内预算" in caplog.text
