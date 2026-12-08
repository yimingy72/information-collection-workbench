"""Regression tests for the platform-resilience/contract fixes.

Everything here is offline: fake repositories, fake limiters and in-process
ASGI calls. No real proxy, Hunter, MIIT or Tianyancha traffic.
"""
from __future__ import annotations

import json
from datetime import datetime, timezone
from uuid import uuid4

import pytest
from cryptography.fernet import Fernet
from fastapi import HTTPException

from app import hunter_proxy_pool as hpp
from app import main
from app.icp_budget import IcpSharedRateLimited
from app.models import ManualProxyImportRequest, ManualProxyRequest
from app.subdomain_engine.base import SourceFailure
from app.subdomain_sources import encrypt_credentials


NOW = datetime.now(timezone.utc)


def proxy_row(**changes):
    return dict(
        id=uuid4(), scheme="http", host="proxy.test", port=8080, username="user",
        password="stored-private-secret", region_hint="unknown", tyc_ok=False,
        tyc_checked_at=None, egress_ip=None, egress_checked_at=None, enabled=True,
        status="ok", latency_ms=42, failure_count=0, cooldown_seconds=0,
        last_error="", last_tested_at=NOW, created_at=NOW, updated_at=NOW, **changes,
    )


class ConfigPool:
    def __init__(self, hunter_ciphertext: bytes | None):
        self.hunter_ciphertext = hunter_ciphertext
        self.queries = []

    async def fetch(self, query, *args):
        self.queries.append((query, args))
        return []

    async def fetchrow(self, query, *args):
        self.queries.append((query, args))
        if "FROM subdomain_source_settings" in query:
            source_id = args[0]
            return {
                "source_id": source_id, "enabled": True, "proxy_mode": "pool",
                "public_values": {}, "credentials_ciphertext": (
                    self.hunter_ciphertext if source_id == "hunter" else None),
                "revision": 1, "credential_revision": 1, "last_test": None,
                "updated_at": NOW,
            }
        return {"id": uuid4()}


@pytest.mark.asyncio
async def test_missing_credentials_key_never_breaks_get_runtime_config(monkeypatch):
    from app.repository import Repository

    monkeypatch.setenv("SUBDOMAIN_CREDENTIALS_KEY", Fernet.generate_key().decode())
    ciphertext = encrypt_credentials("hunter", {"api_key": "private-fixture"})
    monkeypatch.delenv("SUBDOMAIN_CREDENTIALS_KEY")
    monkeypatch.delenv("SUBDOMAIN_CREDENTIALS_KEY_FILE", raising=False)
    monkeypatch.setenv("SUBDOMAIN_CREDENTIALS_ENV", "production")

    config = await Repository(ConfigPool(ciphertext), None).get_runtime_config()
    assert config["manual_proxies"] == [] and config["proxy_pool_nodes"] == []
    assert config["subdomain_api"]["hunter_key"] == ""
    assert config["subdomain_api"]["fofa_key"] == ""
    assert config["subdomain_api"]["credential_error"]["code"] == "CREDENTIALS_KEY_UNAVAILABLE"
    assert "private-fixture" not in json.dumps(config, default=str)


@pytest.mark.asyncio
async def test_health_reports_key_availability_but_stays_ok(monkeypatch):
    class Pool:
        async def fetchval(self, query):
            assert query == "SELECT 1"
            return 1

    monkeypatch.setattr(main, "pool", Pool())
    monkeypatch.delenv("SUBDOMAIN_CREDENTIALS_KEY", raising=False)
    monkeypatch.delenv("SUBDOMAIN_CREDENTIALS_KEY_FILE", raising=False)
    monkeypatch.setenv("SUBDOMAIN_CREDENTIALS_ENV", "production")
    assert await main.health() == {"status": "ok", "credentials_key_ok": False}
    monkeypatch.setenv("SUBDOMAIN_CREDENTIALS_KEY", Fernet.generate_key().decode())
    assert await main.health() == {"status": "ok", "credentials_key_ok": True}


@pytest.mark.asyncio
async def test_proxy_pool_settings_returns_actionable_credential_code(monkeypatch):
    class Repo:
        async def get_proxy_pool_settings(self):
            raise SourceFailure("CREDENTIALS_KEY_UNAVAILABLE", "主密钥不可用")

    monkeypatch.setattr(main, "repo", Repo())
    response = await main.get_proxy_pool_settings()
    assert response.status_code == 503
    assert json.loads(response.body)["error"]["code"] == "CREDENTIALS_KEY_UNAVAILABLE"


class ProxyRepo:
    def __init__(self, row):
        self.row = row
        self.captured = None

    async def get_manual_proxy(self, proxy_id):
        return dict(self.row)

    async def update_manual_proxy(self, proxy_id, **values):
        self.captured = values
        password = self.row["password"] if values["password"] is None else values["password"]
        return {**self.row, **values, "password": password, "updated_at": NOW}


@pytest.mark.asyncio
@pytest.mark.parametrize("url, request_kwargs, expected", [
    ("http://proxy.test:8080", {}, None),
    ("http://proxy.test:8081", {"keep_password": True}, None),
    ("http://user:new-private-secret@proxy.test:8080", {}, "new-private-secret"),
    ("http://proxy.test:8080", {"clear_password": True}, ""),
    ("http://proxy.test:8080", {"keep_password": False}, ""),
])
async def test_manual_proxy_edit_only_changes_password_explicitly(monkeypatch, url, request_kwargs, expected):
    repo = ProxyRepo(proxy_row())
    monkeypatch.setattr(main, "repo", repo)
    response = await main.update_manual_proxy(
        repo.row["id"], ManualProxyRequest(proxy_url=url, **request_kwargs))
    assert repo.captured["password"] == expected
    assert response.has_password is (expected is None or bool(expected))


def test_manual_proxy_password_intent_conflict_is_rejected():
    with pytest.raises(ValueError):
        ManualProxyRequest(proxy_url="http://proxy.test:8080", keep_password=False, clear_password=True)


@pytest.mark.asyncio
async def test_batch_import_keeps_cooldown_nodes_and_deletes_only_explicit_failures(monkeypatch):
    class Repo:
        def __init__(self):
            self.rows, self.deleted = [], None

        async def list_manual_proxies(self):
            return [dict(row) for row in self.rows]

        async def import_manual_proxies(self, values, enabled):
            self.rows = [{**value, "id": uuid4(), "status": "configured"} for value in values]
            return len(self.rows)

        async def delete_manual_proxies(self, ids):
            self.deleted = list(ids)
            return len(ids)

    repo = Repo()
    monkeypatch.setattr(main, "repo", repo)

    async def failing_probe(proxy_id):
        status = {repo.rows[0]["id"]: 429, repo.rows[1]["id"]: 502, repo.rows[2]["id"]: 409}[proxy_id]
        raise HTTPException(status, "synthetic")

    monkeypatch.setattr(main, "test_manual_proxy", failing_probe)
    response = await main.import_manual_proxies(ManualProxyImportRequest(
        content=("http://one.test:8080\nhttp://two.test:8080\nhttp://three.test:8080"),
        only_healthy=True,
    ))
    assert response.added == 2 and response.failed == 1 and response.deferred_cooldown == 2
    assert repo.deleted == [repo.rows[1]["id"]]
    assert "保留" in response.notice and "configured" in response.notice


@pytest.mark.asyncio
@pytest.mark.parametrize("upstream, expected_cooldowns", [(False, []), (True, [(None, 8.0)])])
async def test_manual_proxy_shared_cooldown_only_extends_on_fresh_upstream_429(
        monkeypatch, upstream, expected_cooldowns):
    cooldowns, restored = [], []

    class Repo:
        pool = object()

        async def get_manual_proxy(self, proxy_id):
            return proxy_row()

        async def set_manual_proxy_result(self, proxy_id, **kwargs):
            restored.append(kwargs)
            return {"updated_at": NOW}

    class Limiter:
        def __init__(self, pool):
            pass

        async def check_global(self):
            return None

        async def run(self, scope, operation):
            raise IcpSharedRateLimited(8.0, upstream=upstream)

        async def cooldown(self, scope, seconds):
            cooldowns.append((scope, seconds))

    monkeypatch.setattr(main, "repo", Repo())
    monkeypatch.setattr(main, "SharedIcpLimiter", Limiter)
    with pytest.raises(HTTPException) as raised:
        await main.test_manual_proxy(uuid4())
    assert raised.value.status_code == 429
    assert cooldowns == expected_cooldowns
    assert restored and restored[-1]["status"] == "ok"


@pytest.mark.asyncio
async def test_balance_egress_follows_hunter_egress_mode(monkeypatch):
    class Repo:
        async def get_proxy_pool_settings(self):
            return {"hunter_key": ""}

    monkeypatch.setattr(hpp.settings, "hunter_egress_mode", "direct")
    data = await hpp.HunterProxyPoolService(Repo()).balance()
    assert data["configured"] is False and data["egress"] == "direct"
    monkeypatch.setattr(hpp.settings, "hunter_egress_mode", "proxy")
    data = await hpp.HunterProxyPoolService(Repo()).balance()
    assert data["egress"] == "proxy"


@pytest.mark.asyncio
async def test_hunter_balance_view_keeps_reported_direct_egress(monkeypatch):
    class Repo:
        async def get_proxy_pool_settings(self):
            return {}

    class Service:
        def __init__(self, repo):
            pass

        async def balance(self):
            return {"configured": True, "rest_free_point": 1, "day_free_point": 2,
                    "rest_equity_point": 3, "egress": "direct"}

    monkeypatch.setattr(main, "repo", Repo())
    monkeypatch.setattr(main, "HunterProxyPoolService", Service)
    view = await main.get_hunter_balance()
    assert view.egress == "direct" and view.masked_key == ""
