from __future__ import annotations

import asyncio
import contextlib
import statistics
from datetime import datetime, timezone
from typing import Any
from uuid import uuid4

import httpx

from app.icp_budget import retry_after_seconds
from app.proxy_pool import ProxyPoolTransport, redact_proxy_error, require_proxy_urls
from app.proxy_sources.base import SourceHttpError, parse_candidate
from app.proxy_sources.catalog import ProxySourceRegistry, default_registry
from app.proxy_sources.prober import ProbeResult, probe_candidates


def counters() -> dict[str, Any]:
    return dict.fromkeys(("raw", "fetched", "unique", "added", "duplicate", "cooldown_skipped",
                          "stage1_done", "stage1_ok", "stage2_done", "tls_ok", "global_ok", "cn_ok", "errors"), 0)


def run_view(row: Any) -> dict:
    data = dict(row)
    stats = {**counters(), **(data.pop("stats", None) or {})}
    # Database fencing tokens are internal, not public execution identifiers.
    data.pop("worker_token", None)
    data.pop("lease_until", None)
    return {**stats, **data, "summary": stats}


class ProxySourceService:
    def __init__(self, repo, registry: ProxySourceRegistry | None = None) -> None:
        self.repo = repo
        self.registry = registry or default_registry()

    async def sources(self) -> list[dict]:
        settings = await self.repo.get_proxy_pool_settings()
        rows = await self.repo.list_proxy_sources()
        items = []
        for row in rows:
            data = dict(row)
            items.append({key: data[key] for key in
                          ("id", "kind", "label", "protocols", "enabled", "tier", "refresh_seconds",
                           "last_run_at", "next_due_at", "last_error", "stats")})
            items[-1].update(configured=data["kind"] != "hunter" or bool(settings.get("hunter_key")),
                             running=bool(data.get("running_run_id")), last_run_id=data.get("last_run_id"))
            items[-1]["last_error"] = redact_proxy_error(ValueError(data["last_error"])) if data["last_error"] else ""
        return items

    async def enqueue(self, source_ids: list[str] | None = None) -> dict:
        if source_ids is None:
            source_ids = [row["id"] for row in await self.repo.list_proxy_sources() if row["enabled"]]
        for source_id in source_ids:
            if source_id not in self.registry.sources:
                raise ValueError("代理来源不存在")
        run = await self.repo.enqueue_proxy_source_run(sorted(set(source_ids)))
        return {"run_id": run["id"], "status": run["status"], "source_ids": run["source_ids"],
                "message": "已启动后台采集与两级测活"}

    async def probe_nodes(self, nodes: list[dict], *, force: bool = False,
                          token=None, on_result=None) -> dict:
        token = token or uuid4()
        claimed = await self.repo.claim_source_probe_nodes([n["id"] for n in nodes], token, force=force)
        by_endpoint = {n["endpoint_key"]: n for n in claimed}
        candidates = [c for n in claimed if (c := parse_candidate(n["url"])) is not None]
        pending: list[dict] = []
        last_flush = asyncio.get_running_loop().time()

        async def save(result: ProbeResult) -> None:
            nonlocal last_flush
            pending.append(result.row())
            if len(pending) >= 100 or asyncio.get_running_loop().time() - last_flush >= .5:
                batch, pending[:] = list(pending), []
                last_flush = asyncio.get_running_loop().time()
                await self.repo.save_generic_probe_results(batch, token)
            if on_result:
                await on_result(result)

        results = await probe_candidates(candidates, on_result=save)
        await self.repo.save_generic_probe_results(pending, token)
        saved = {n["id"]: dict(n) for n in await self.repo.proxy_pool_nodes_by_ids([n["id"] for n in claimed])}
        items = [{"id": by_endpoint[r.candidate.endpoint_key]["id"],
                  "status": saved.get(by_endpoint[r.candidate.endpoint_key]["id"], {}).get("status", "dead"),
                  "latency_ms": r.latency_ms,
                  "error": r.error, "skipped": False, "success": r.global_ok} for r in results]
        ok = sum(r.global_ok for r in results)
        return {"items": items, "ok": ok, "failed": len(results) - ok,
                "skipped": len(nodes) - len(results), "limited": False, "message": "通用两级检测完成"}

    async def _heartbeat(self, run_id, token) -> None:
        while True:
            await asyncio.sleep(25)
            await self.repo.heartbeat_proxy_source_run(run_id, token)

    async def execute_one(self) -> bool:
        token = uuid4()
        run = await self.repo.claim_proxy_source_run(token)
        if run is None:
            return False
        run_id = run["id"]
        stats = {**counters(), **(run["stats"] or {})}
        per_source = dict(run["per_source"] or {})
        seen: set[str] = set()
        heartbeat = asyncio.create_task(self._heartbeat(run_id, token))
        last_save = 0.0
        progress_lock = asyncio.Lock()

        async def snapshot(phase="probing"):
            await self.repo.save_proxy_source_run(run_id, token, phase=phase, stats=stats, per_source=per_source)

        try:
            states = {r["id"]: dict(r) for r in await self.repo.list_proxy_sources()}
            for source_id in run["source_ids"]:
                if per_source.get(source_id, {}).get("status") in {"succeeded", "failed", "blocked"}:
                    continue
                source = self.registry.get(source_id)
                local = {**counters(), "status": "running", "coverage_complete": True}
                per_source[source_id] = local
                cache: dict = {}
                membership: dict[str, dict] = {}
                latencies = []
                error = ""
                retry = 0
                try:
                    await snapshot("fetching")
                    if source.kind == "hunter":
                        from app.hunter_proxy_pool import HunterProxyPoolService
                        fetched = await HunterProxyPoolService(self.repo).fetch_enabled_queries(probe_inline=False)
                        local.update({k: fetched.get(k, 0) for k in ("records", "added", "duplicate", "cooldown_skipped")})
                        local["raw"] = local["fetched"] = fetched.get("records", 0)
                        local["unique"] = fetched.get("nodes", 0)
                        nodes = fetched.get("pending_nodes", [])
                        membership = {p["url"]: {"endpoint_key": p["url"], "added": False, "cooldown_skipped": True}
                                      for p in fetched.get("candidates", [])}
                        for node in fetched.get("all_nodes", []):
                            endpoint = node.get("endpoint_key") or node["url"]
                            membership[endpoint] = {"endpoint_key": endpoint, "added": bool(node.get("added")),
                                                    "cooldown_skipped": bool(node.get("cooldown_skipped"))}
                        if fetched.get("errors"):
                            local["errors"] += len(fetched["errors"])
                            error = "Hunter 部分语法采集失败"
                        await self.repo.mark_proxy_pool_fetch(error)
                    else:
                        config = await self.repo.get_runtime_config()
                        # All list HTTP traffic uses the configured, healthy pool.
                        # This path never falls back to a direct HTTP connection.
                        config = {**config, "manual_proxies": [row for row in config.get("manual_proxies", [])
                                    if row.get("status") in {"ok", "ready"}]}
                        routes = require_proxy_urls(config, capability="global_ok")
                        async with httpx.AsyncClient(transport=ProxyPoolTransport(routes), timeout=10,
                                                     trust_env=False, follow_redirects=False) as client:
                            batch = await source.fetch(client, states[source_id])
                        local["raw"] = local["fetched"] = batch.raw
                        local["unique"] = len(batch.candidates)
                        local["not_modified"] = batch.not_modified
                        local["coverage_complete"] = batch.coverage_complete
                        local["coverage_note"] = batch.coverage_note
                        cache = batch.cache
                        nodes = []
                        membership = {c.endpoint_key: {"endpoint_key": c.endpoint_key, "added": False,
                                                       "cooldown_skipped": True} for c in batch.candidates}
                        for offset in range(0, len(batch.candidates), 500):
                            values = [c.row() for c in batch.candidates[offset:offset + 500]]
                            saved = await self.repo.upsert_source_proxy_nodes(values, source_id)
                            local["cooldown_skipped"] += len(values) - len(saved)
                            for node in saved:
                                row = dict(node)
                                membership[row["endpoint_key"]] = {
                                    "endpoint_key": row["endpoint_key"], "added": bool(row["added"]),
                                    "cooldown_skipped": bool(row["cooldown_skipped"])}
                                local["added"] += bool(row["added"])
                                if row["cooldown_skipped"]:
                                    local["cooldown_skipped"] += 1
                                else:
                                    local["duplicate"] += not row["added"]
                                    if not (row["approved"] and row["capabilities"].get("icp_ok")):
                                        nodes.append(row)

                    # A repeated endpoint in another source still gains its
                    # provenance relation, but never another probe in this run.
                    unique_nodes = []
                    for node in nodes:
                        endpoint = node.get("endpoint_key") or node["url"]
                        if endpoint not in seen:
                            seen.add(endpoint)
                            unique_nodes.append(node)
                    union_counts = await self.repo.record_proxy_run_endpoints(run_id, token, list(membership.values()))
                    stats.update(union_counts)

                    async def observed(result: ProbeResult):
                        nonlocal last_save
                        local["stage1_done"] += 1
                        local["stage1_ok"] += result.stage1_ok
                        local["stage2_done"] += result.stage1_ok
                        local["tls_ok"] += result.tls_ok
                        local["global_ok"] += result.global_ok
                        local["cn_ok"] += result.global_ok and result.region == "cn"
                        if result.latency_ms is not None:
                            latencies.append(result.latency_ms)
                        now = asyncio.get_running_loop().time()
                        if now - last_save >= .5:
                            async with progress_lock:
                                if now - last_save >= .5:
                                    last_save = now
                                    for key in counters():
                                        if key not in union_counts:
                                            stats[key] = sum(v.get(key, 0) for v in per_source.values())
                                    await snapshot()

                    await self.probe_nodes(unique_nodes, token=token, on_result=observed)
                    local["status"] = "partial" if error else "succeeded"
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    error = redact_proxy_error(exc)
                    local["status"] = "failed"
                    local["errors"] += 1
                    if isinstance(exc, SourceHttpError) and exc.status == 429:
                        retry = max(60, int(retry_after_seconds(exc.retry_after or "60")))
                    local["error"] = error
                local["p50_ms"] = int(statistics.median(latencies)) if latencies else None
                local["survival_rate"] = local["global_ok"] / local["stage1_done"] if local["stage1_done"] else 0
                for key in counters():
                    if key not in {"unique", "added", "duplicate", "cooldown_skipped"}:
                        stats[key] = sum(v.get(key, 0) for v in per_source.values())
                await self.repo.finish_proxy_source(source_id, run_id, token, stats=local, cache=cache,
                                                     error=error, retry_seconds=retry)
                await snapshot("source_done")
            statuses = {v["status"] for v in per_source.values()}
            status = "failed" if statuses == {"failed"} else "partial" if statuses & {"failed", "partial"} else "succeeded"
            await self.repo.save_proxy_source_run(run_id, token, phase="done", stats=stats,
                                                   per_source=per_source, status=status)
            await self.repo.release_proxy_source_run(run_id, token)
        finally:
            heartbeat.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await heartbeat
        return True

    async def tick(self) -> None:
        await self.repo.cleanup_proxy_source_runs()
        now = datetime.now(timezone.utc)
        settings = await self.repo.get_proxy_pool_settings()
        due = [r["id"] for r in await self.repo.list_proxy_sources()
               if r["enabled"] and not r["running_run_id"] and r["next_due_at"] <= now
               and (r["id"] != "hunter" or settings.get("hunter_key"))]
        if due:
            await self.enqueue(due)
        # Source errors are isolated per source; a dead Hunter bootstrap cannot
        # prevent already queued public sources from being processed.
        await self.execute_one()
        rows = await self.repo.due_generic_proxy_nodes()
        if rows:
            await self.probe_nodes([dict(row) for row in rows])
