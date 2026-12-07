"""Controlled discovery benchmark; no sockets or upstream requests.

1000 fixed candidates (95% dead), old single-stage width=20/timeout=10s
versus production two-stage workers width=250+30/S1 timeout=2s. Default
time scale=.02 accelerates timeout simulation, preserving their 5:1 ratio.
This measures the discovery scheduler, NOT live ICP or real proxy latency.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import random
import statistics
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
from app.proxy_sources.base import Candidate
from app.proxy_sources.prober import ProbeResult, probe_candidates


async def compare(scale: float) -> dict:
    candidates = [Candidate("socks5", f"11.0.{i // 250}.{i % 250 + 1}", 1080) for i in range(1000)]
    random.Random(20261207).shuffle(candidates)
    alive = {c.endpoint_key for c in candidates[:50]}
    old_sem = asyncio.Semaphore(20)

    async def single(c):
        async with old_sem:
            await asyncio.sleep((.2 if c.endpoint_key in alive else 10) * scale)
            return c.endpoint_key if c.endpoint_key in alive else None

    started = time.perf_counter()
    old = await asyncio.gather(*(single(c) for c in candidates))
    old_seconds = time.perf_counter() - started

    async def handshake(c):
        await asyncio.sleep((.05 if c.endpoint_key in alive else 2) * scale)
        if c.endpoint_key not in alive:
            raise TimeoutError("simulated dead endpoint")

    async def verify(c):
        await asyncio.sleep(.2 * scale)
        return ProbeResult(c, stage1_ok=True, tls_ok=True, global_ok=True)

    started = time.perf_counter()
    results = await probe_candidates(candidates, stage1_concurrency=250, stage2_concurrency=30,
                                      handshake=handshake, verify=verify)
    new_seconds = time.perf_counter() - started
    assert {x for x in old if x} == {r.candidate.endpoint_key for r in results if r.global_ok} == alive
    return {"old_seconds": round(old_seconds, 4), "new_seconds": round(new_seconds, 4),
            "speedup": round(old_seconds / new_seconds, 2), "discovered": len(alive)}


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--time-scale", type=float, default=.02)
    parser.add_argument("--repeats", type=int, default=3)
    args = parser.parse_args()
    if not 0 < args.time_scale <= 1 or not 1 <= args.repeats <= 10:
        parser.error("time-scale: (0,1], repeats: [1,10]")
    samples = [await compare(args.time_scale) for _ in range(args.repeats)]
    old = statistics.median(s["old_seconds"] for s in samples)
    new = statistics.median(s["new_seconds"] for s in samples)
    print(json.dumps({"mode": "local asyncio simulation, no external traffic", "candidates": 1000,
        "dead": 950, "alive": 50, "old_concurrency": 20, "stage1_concurrency": 250,
        "stage2_concurrency": 30, "time_scale": args.time_scale, "samples": samples,
        "median_old_seconds": old, "median_new_seconds": new, "speedup": round(old / new, 2)}, indent=2))
    assert old / new >= 10, "discovery scheduler benchmark did not reach 10x"


if __name__ == "__main__":
    asyncio.run(main())
