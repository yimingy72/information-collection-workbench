#!/usr/bin/env python3
"""Offline equal-input replay of pre-Phase-2 vs continuous subdomain engine.

Run: PYTHONPATH=backend python scripts/benchmark_subdomain_stream.py --repeats 3
No upstream DNS/HTTP is performed. The old engine is loaded from a git object,
not installed or executed from a downloaded source. HTTP fixture latency is
50 ms; baseline has 20 workers, current scales from its one healthy tunnel.
Report real ratios, not a 10x claim for every workload.
"""
from __future__ import annotations

import argparse
import asyncio
import json
from pathlib import Path
import statistics
import subprocess
import sys
import time
import types
from uuid import uuid4

import httpx
import dns.rrset

from app import subdomains as current
from app.subdomain_engine.collectors import DNSCollector
from app.subdomain_engine.catalog import get_spec
from app.subdomain_engine.transport import CollectorContext
from app.subdomain_engine.pipeline import dynamic_http_concurrency


class Repo:
    def __init__(self):
        self.rows, self.first_at, self.started = {}, None, time.perf_counter()
    async def get_runtime_config(self):
        return {"manual_proxies": [{"enabled": True, "status": "ok", "host": "offline.invalid", "port": 8080,
                                    "scheme": "http", "username": "", "password": ""}]}
    async def update_subdomain_progress(self, *args, **kwargs):
        pass
    async def subdomain_result_count(self, *args):
        return len(self.rows)
    async def add_subdomain_results(self, run, rows):
        inserted = 0
        for row in rows:
            key = row["hostname"]
            inserted += key not in self.rows
            prior = self.rows.setdefault(key, {})
            sources = set(prior.get("sources", [])) | set(row["sources"])
            prior.update({k: v for k, v in row.items() if v not in (None, "", [])})
            prior["sources"] = sorted(sources)
        if rows and self.first_at is None:
            self.first_at = time.perf_counter() - self.started
        return inserted


def old_engine(ref):
    source = subprocess.check_output(["git", "show", f"{ref}:backend/app/subdomains.py"], text=True)
    module = types.ModuleType("subdomain_pre_phase2_replay")
    sys.modules[module.__name__] = module
    exec(compile(source, f"git:{ref}:subdomains.py", "exec"), module.__dict__)
    return module


async def replay(api, batch_size, latency):
    repo, resolved_at = Repo(), {}
    fixtures = {f"source-{source}": {f"s{source}-p{n}.example.com" for n in range(batch_size)}
                | {f"shared{n}.example.com" for n in range(batch_size // 5)} for source in range(13)}
    expected = set().union(*fixtures.values())
    async def source(repo, name, fn, client, root, **kwargs):
        await asyncio.sleep(0)
        return name, fixtures[name], ""
    async def resolve(host):
        await asyncio.sleep(0.001)
        resolved_at[host] = time.perf_counter() - repo.started
        return current.ResolvedHost(host, ["93.184.216.34"])
    async def probe(client, resolved, root):
        await asyncio.sleep(latency)
        return current.HttpProbe(f"https://{resolved.hostname}/", 200, "Fixture")
    replacements = {"PASSIVE_SOURCES": tuple((name, "collect_crtsh") for name in fixtures), "_call_source": source,
                    "resolve_hostname": resolve, "probe_http": probe,
                    "_wildcard_ips": lambda _: asyncio.sleep(0, result=set())}
    saved = {name: getattr(api, name) for name in replacements}
    try:
        for name, value in replacements.items():
            setattr(api, name, value)
        await api.collect_subdomains(repo, uuid4(), ["example.com"],
            {"passive": True, "brute_force": False, "deep_scan": False, "http_probe": True}, lease_id=uuid4())
    finally:
        for name, value in saved.items():
            setattr(api, name, value)
    elapsed = time.perf_counter() - repo.started
    assert set(repo.rows) == expected == set(resolved_at), "Replay lost candidates"
    assert all(row["http_status"] == 200 for row in repo.rows.values()), "Enrichment not drained"
    for host, row in repo.rows.items():
        assert set(row["sources"]) == {name for name, hosts in fixtures.items() if host in hosts}
    dns_times = sorted(resolved_at.values())
    return {"first_dns_persist_seconds": repo.first_at, "dns_p90_seconds": dns_times[int(len(dns_times)*0.9)],
            "total_seconds": elapsed, "results": len(expected), "missed": 0, "source_union_errors": 0}


async def record_requests(old):
    old_requests, system_queries = 0, 0
    async def handler(request):
        nonlocal old_requests
        old_requests += 1
        await asyncio.sleep(0.05)
        return httpx.Response(200, json={"Answer": [{"data": "0 0 443 api.example.com."}]})
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        await asyncio.gather(old.collect_dns_records(client, "example.com"), old.collect_srv_records(client, "example.com"))
    class Resolver:
        async def records(self, name, kind):
            nonlocal system_queries
            system_queries += 1
            return dns.rrset.from_text(name, 60, "IN", "SRV", "0 0 443 api.example.com.")
    contexts = [CollectorContext(get_spec(sid), None, resolver=Resolver()) for sid in ("dns_records", "srv_records")]
    for ctx in contexts:
        _ = [b async for b in DNSCollector(ctx.spec).collect(ctx, "example.com")]
    assert old_requests == 26 and sum(ctx.requests for ctx in contexts) == 0 and system_queries == 26
    return {"baseline_alidns_http_requests_per_root": old_requests,
            "continuous_dns_http_requests_per_root": 0, "system_dns_queries_per_root": system_queries}


async def main(args):
    old = old_engine(args.baseline)
    report = {"baseline": args.baseline, "repeats": args.repeats, "sources": 13,
              "http_fixture_ms": args.http_ms,
              "http_concurrency": {"baseline": old.HTTP_CONCURRENCY, "continuous": dynamic_http_concurrency(["http://offline.invalid:8080"])},
              "network": "offline fixtures only",
              "record_queries": await record_requests(old), "workloads": []}
    for size in args.batch_sizes:
        runs = {"baseline": [], "continuous": []}
        for _ in range(args.repeats):
            for name, api in (("baseline", old), ("continuous", current)):
                result = await replay(api, size, args.http_ms/1000)
                runs[name].append(result)
                print(json.dumps({"batch_size": size, "engine": name, **result}), flush=True)
        medians = {name: {metric: statistics.median(r[metric] for r in values) for metric in values[0]}
                   for name, values in runs.items()}
        ratios = {metric: medians["baseline"][metric] / medians["continuous"][metric]
                  for metric in ("first_dns_persist_seconds", "dns_p90_seconds", "total_seconds")}
        report["workloads"].append({"candidates_per_source": size, "medians": medians, "speedup": ratios})
    Path(args.output).write_text(json.dumps(report, indent=2) + "\n")
    if old._DNS_EXECUTOR:
        old._DNS_EXECUTOR.shutdown(wait=True)
    print(json.dumps(report, indent=2), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", default="34f8585")
    parser.add_argument("--batch-sizes", type=int, nargs="+", default=[1, 100, 800])
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--http-ms", type=float, default=50)
    parser.add_argument("--output", default="/tmp/subdomain-stream-benchmark.json")
    asyncio.run(main(parser.parse_args()))
