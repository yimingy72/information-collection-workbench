"""Deterministic offline replay. No sockets, DNS or upstream traffic.

Runs the real old/new collector, paginator, Tianyancha and ICP scheduler with
MockTransport and an in-memory repository. Shared ICP HTTP/lease policy is a
deterministic fixture model, NOT a PostgreSQL or production speed claim.
The unchanged subdomain stage is reported separately at its native 20 slots;
its modeled time must not be omitted when evaluating the whole scan target.
"""
from __future__ import annotations

import argparse
import asyncio
from collections import Counter
import hashlib
import heapq
import json
import logging
from pathlib import Path
import platform
import math
import resource
import statistics
import subprocess
import sys
import types
import time
from unittest.mock import patch
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))
import httpx
from app import collector, miit
from app.providers import pagination, tianyancha
from app.settings import settings

BASELINE = "34f8585f6a0a8b4b198de394533298dae1d4b8ce"
MANIFEST = dict(companies=1280, investment_pages=3000, icp_pages=1280, roots=70, candidates=10000,
                exits=40, investment_rtt=1.0, investment_budget_per_minute=50,
                icp_warm_seconds=3.5, icp_cold_seconds=15.0, auth_uses=4,
                auth_renewal="S: every four pages as specified in Phase 1; pure ICP: actual 20s TTL / 8s renew lead",
                icp_page_and_http_budget="5/8s", icp_completion_gap=0.4, global_icp_leases=40,
                native_http_slots=20, http_seconds=1.0, result_cache_hits=0, fault_seed=0,
                keys_configured=[], source_options="fixed complete synthetic fixture; no live sources")


class VirtualLoop(asyncio.SelectorEventLoop):
    """Advance timers only once all runnable callbacks have drained."""
    def __init__(self):
        super().__init__()
        self.now = 1000.0
        self.ticks = 0

    def time(self):
        return self.now

    def _run_once(self):
        # Real monotonic clocks advance during callbacks too. A fixed 1 us
        # execution tick prevents rounding-boundary timers from spinning at
        # an identical timestamp forever, identically on both implementations.
        self.now += 0.000001
        self.ticks += 1
        if self.ticks > 500000:
            raise RuntimeError(f"fixture scheduler did not converge at {self.now}; ready={list(self._ready)[:3]}")
        if not self._ready and self._scheduled:
            self.now = max(self.now, self._scheduled[0]._when)
        # All fixture I/O is MockTransport. Never wait on a real selector.
        select = self._selector.select
        self._selector.select = lambda timeout=None: select(0)
        try:
            super()._run_once()
        finally:
            self._selector.select = select


def old_module(path, name):
    module = types.ModuleType(name)
    sys.modules[name] = module
    source = subprocess.check_output(["git", "show", f"{BASELINE}:{path}"], cwd=ROOT, text=True)
    exec(compile(source, path, "exec"), module.__dict__)
    return module


def baseline_modules():
    old_pages = old_module("backend/app/providers/pagination.py", "replay_old_pages")
    with patch.dict(sys.modules, {"app.providers.pagination": old_pages}):
        old_tyc = old_module("backend/app/providers/tianyancha.py", "replay_old_tyc")
        old_miit = old_module("backend/app/miit.py", "replay_old_miit")
        with patch.dict(sys.modules, {"app.providers.tianyancha": old_tyc, "app.miit": old_miit}):
            old_collector = old_module("backend/app/collector.py", "replay_old_collector")
    return old_tyc, old_miit, old_collector


class MemoryRepo:
    def __init__(self):
        self.names = []
        self.entities = {}
        self.states = {}
        self.records = set()
        self.relationships = set()
        self.arrivals = {}
        self.work = {}

    async def get_runtime_config(self):
        return {"manual_proxies": [dict(id=uuid4(), scheme="http", host=f"exit{i}.test", port=8080,
                                        enabled=True, status="ok") for i in range(40)]}

    async def upsert_entity(self, provider, external_id, name, payload):
        self.entities[(provider, external_id)] = name
        return name

    async def upsert_entities(self, rows):
        return [await self.upsert_entity(*row) for row in rows]

    async def add_result(self, run, entity, category, payload, *args):
        if category in {"invest", "company_selection"} and entity not in self.names:
            self.names.append(entity)
        if category == "icp":
            self.records.add((entity, payload["domain"]))
            domain = payload["domain"]
            self.arrivals.setdefault(domain, asyncio.get_running_loop().time())

    async def add_results(self, rows):
        for row in rows:
            await self.add_result(*row)

    async def add_relationships(self, rows):
        self.relationships.update((row[1], row[2]) for row in rows)

    async def entity_names_for_run(self, *args):
        return self.names[:]

    async def entity_names_since(self, run, rel, result):
        return self.names[rel:], len(self.names), 0

    async def has_results(self, *args):
        return bool(self.names)

    async def register_icp_companies(self, run, names):
        for name in names:
            self.states.setdefault(name, "pending")

    async def update_icp_company(self, run, name, state, **kwargs):
        self.states[name] = state

    async def record_scan_work(self, run, kind, stage, key, state):
        self.work[(stage, key)] = state

    async def heartbeat(self, *args, **kwargs):
        pass

    touch_run = heartbeat


class Fixture:
    def __init__(self, pure_icp=False):
        self.pure_icp = pure_icp
        self.invest_routes = []
        self.invest_stamps = {}
        self.invest_peak_per_minute = 0
        self.icp_queries = 0
        self.http_requests = 0
        self.active = self.peak = 0
        self.global_slots = asyncio.Semaphore(40)
        self.locks, self.auth, self.stamps, self.finished = {}, {}, {}, {}

    def tyc_transport(self, route):
        async def respond(request):
            if request.url.path == tianyancha.INVEST_URL:
                now = asyncio.get_running_loop().time()
                stamps = self.invest_stamps.setdefault(route, [])
                stamps.append(now)
                used = sum(now-stamp < 60-1e-7 for stamp in stamps)
                self.invest_peak_per_minute = max(self.invest_peak_per_minute, used)
                assert used <= 60, "physical Tianyancha packets exceeded the hard ceiling"
            await asyncio.sleep(1)
            if request.url.path == tianyancha.SEARCH_URL:
                return httpx.Response(200, json={"state": "ok", "data": {
                    "companyList": [{"id": "0", "name": "company0"}]}})
            assert request.url.path == tianyancha.INVEST_URL
            self.invest_routes.append(route)
            body = json.loads(request.content)
            company, page = int(body["gid"]), int(body["pageNum"])
            if company == 0:
                total = 1279
                rows = [dict(id=str(i), name=f"company{i}", percent=100)
                        for i in range((page - 1) * 100 + 1, min(1280, page * 100 + 1))]
            else:
                total = 300 if company <= 429 else 200
                rows = [dict(id=f"filtered-{company}-{i}", name=f"filtered-{company}-{i}", percent=0)
                        for i in range((page - 1) * 100, min(total, page * 100))]
            return httpx.Response(200, json={"state": "ok", "data": {"result": rows, "total": total}})
        return httpx.MockTransport(respond)

    async def packet(self, route, service):
        now = asyncio.get_running_loop().time
        stamps = self.stamps.setdefault(route, [])
        recent = [stamp for stamp in stamps if now() - stamp < 8]
        delay = max(0, self.finished.get(route, 0) + 0.4 - now())
        if len(recent) >= 5:
            delay = max(delay, 8 - (now() - recent[-5]))
        if delay:
            await asyncio.sleep(delay)
        stamps.append(now())
        assert sum(now() - stamp < 8 - 1e-7 for stamp in stamps) <= 5
        assert now() + 1e-7 >= self.finished.get(route, 0) + 0.4
        self.http_requests += 1
        await asyncio.sleep(service)
        self.finished[route] = now()

    async def icp_response(self, request):
        route = request.headers["X-Workbench-Proxy-Url"]
        lock = self.locks.setdefault(route, asyncio.Lock())
        async with lock, self.global_slots:
            self.active += 1
            self.peak = max(self.peak, self.active)
            try:
                now = asyncio.get_running_loop().time
                auth = self.auth.get(route)
                reason = "initial" if not auth else "ttl" if self.pure_icp and auth["expires"] <= now() + 8 else "uses" if auth["uses"] >= 4 else None
                cold = reason is not None
                if cold:
                    for _ in range(3):
                        await self.packet(route, (11.5 - 1.2) / 3)
                    auth = {"uses": 0, "expires": now() + 20}
                    self.auth[route] = auth
                if request.url.path == "/internal/warmup":
                    return httpx.Response(200, json={"code": 200, "reused": not cold})
                assert request.url.path == "/query/web"
                self.icp_queries += 1
                name = request.url.params["search"]
                await self.packet(route, 3.5)
                auth["uses"] += 1
                index = int(name.removeprefix("company"))
                return httpx.Response(200, json={"code": 200, "params": {"total": 1, "pages": 1, "list": [
                    dict(unitName=name, mainLicence=f"fixture-{index}", serviceLicence=f"fixture-{index}-1",
                         domain=f"r{index % 70}.example.test")]}, "diagnostics": {
                             "page_kind": "cold" if cold else "warm", "auth_reason": reason}})
            finally:
                self.active -= 1


def downstream_model(arrivals):
    # Unchanged native HTTP cap, not a hypothetical 160-slot future engine.
    lanes = [0.0] * MANIFEST["native_http_slots"]
    heapq.heapify(lanes)
    hosts = set()
    for domain, arrival in sorted(arrivals.items(), key=lambda item: item[1]):
        index = int(domain.split(".")[0][1:])
        count = 143 if index < 60 else 142
        for host in range(count):
            finish = max(arrival, heapq.heappop(lanes)) + MANIFEST["http_seconds"]
            heapq.heappush(lanes, finish)
            hosts.add(f"h{host}.{domain}")
    return max(lanes), hosts


async def replay(modules, pure_icp=False):
    tyc, icp, collect = modules
    tyc.reset_investment_budget()
    tyc.configure_investment_budget(None)
    fixture, repo = Fixture(pure_icp), MemoryRepo()
    cpu_start = time.process_time()
    original_client = httpx.AsyncClient

    def client(*args, **kwargs):
        if str(kwargs.get("base_url", "")) == settings.miit_api_url:
            kwargs["transport"] = httpx.MockTransport(fixture.icp_response)
        assert kwargs.get("transport") is not None, "offline replay forbids network transports"
        return original_client(*args, **kwargs)

    start = asyncio.get_running_loop().time()
    with patch.object(tyc, "_invest_clock", asyncio.get_running_loop().time), patch.object(httpx, "AsyncClient", client):
        if pure_icp:
            errors = await icp.collect_icp(repo, uuid4(), [f"company{i}" for i in range(2546)])
        else:
            source = tyc.AnonymousTianyancha("https://tyc.fixture.test", proxy=[f"http://exit{i}.test:8080" for i in range(40)],
                                              transport_factory=fixture.tyc_transport)
            try:
                errors = await collect.collect_run(repo, [source], collect.RunSpec(uuid4(), "company0", 2, 51, ["invest"]))
            finally:
                await source.close()
    end = asyncio.get_running_loop().time()
    expected = 2546 if pure_icp else 1280
    assert not errors, errors
    assert len(repo.records) == expected and len(repo.states) == expected
    assert set(repo.states.values()) == {"complete"}
    assert fixture.icp_queries >= expected and fixture.peak <= 40
    if not pure_icp:
        assert len(repo.names) == 1280 and len(repo.relationships) == 1279
        assert len(fixture.invest_routes) == 3000
    downstream_end, hosts = (end, set()) if pure_icp else downstream_model(repo.arrivals)
    if not pure_icp:
        assert len(hosts) == 10000
    return dict(core_seconds=round(end-start, 4), whole_scan_model_seconds=round(max(end, downstream_end)-start, 4),
                cpu_seconds=round(time.process_time()-cpu_start, 4), peak_rss_kib=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
                verified_companies=len(repo.records), investment_pages=len(fixture.invest_routes), roots=len(repo.arrivals),
                candidates=len(hosts), result_hash=hashlib.sha256(repr(sorted(repo.records)).encode()).hexdigest(),
                host_hash=hashlib.sha256(repr(sorted(hosts)).encode()).hexdigest(), icp_queries=fixture.icp_queries,
                icp_physical_http=fixture.http_requests, max_icp_leases=fixture.peak,
                max_investment_packets_per_exit_per_minute=fixture.invest_peak_per_minute,
                exit_distribution=dict(Counter(fixture.invest_routes)))


def run_once(modules, pure_icp):
    with asyncio.Runner(loop_factory=VirtualLoop) as runner:
        return runner.run(replay(modules, pure_icp))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--output", type=Path, default=Path("/tmp/benchmark-10x-replay.json"))
    args = parser.parse_args()
    if args.repeats < 3:
        parser.error("at least three repeats are required")
    logging.disable(logging.CRITICAL)
    old = baseline_modules()
    new = (tianyancha, miit, collector)
    results = {"S": {"baseline": [], "candidate": []}, "pure_icp_cold": {"baseline": [], "candidate": []}}
    for sample in range(args.repeats):
        for label, modules in (("baseline", old), ("candidate", new)) if sample % 2 == 0 else (("candidate", new), ("baseline", old)):
            for scenario, pure in (("S", False), ("pure_icp_cold", True)):
                print(f"replay sample={sample + 1} side={label} scenario={scenario}", file=sys.stderr, flush=True)
                results[scenario][label].append(run_once(modules, pure))
    comparisons = {}
    for scenario, sides in results.items():
        assert {sample["result_hash"] for samples in sides.values() for sample in samples}.__len__() == 1
        comparisons[scenario] = {}
        for metric in ("core_seconds", "whole_scan_model_seconds"):
            medians = {side: statistics.median(row[metric] for row in samples) for side, samples in sides.items()}
            p95 = {side: sorted(row[metric] for row in samples)[math.ceil(len(samples) * 0.95)-1]
                   for side, samples in sides.items()}
            comparisons[scenario][metric] = {**medians, "speedup": medians["baseline"] / medians["candidate"], "p95": p95}
    core_10x = comparisons["S"]["core_seconds"]["speedup"] >= 10
    whole_10x = comparisons["S"]["whole_scan_model_seconds"]["speedup"] >= 10
    report = dict(manifest={**MANIFEST, "baseline_sha": BASELINE,
                           "pure_icp_cold": {"companies": 2546, "result_cache_hits": 0, "auth_ttl_seconds": 20,
                                             "auth_renew_lead_seconds": 8, "http_stage": False},
                           "candidate_sha": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip(),
                           "candidate_dirty": bool(subprocess.check_output(["git", "status", "--porcelain"], cwd=ROOT)),
                           "python": platform.python_version(), "platform": platform.platform(), "repeats": args.repeats,
                           "scope": "real core code, deterministic mock I/O/in-memory repo; subdomain stage service model; no PG/production validation"},
                  comparisons=comparisons, core_10x_verified=core_10x, whole_scan_10x_verified=whole_10x, samples=results)
    args.output.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n")
    print(json.dumps({"report": str(args.output), "comparisons": comparisons,
                      "core_10x_verified": core_10x, "whole_scan_10x_verified": whole_10x}, indent=2))


if __name__ == "__main__":
    main()
