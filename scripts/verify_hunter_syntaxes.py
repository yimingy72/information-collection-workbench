#!/usr/bin/env python3
"""One-page Hunter verification for the built-in proxy syntaxes.

This is a deliberately tiny, manual tool: one page of 10 records per syntax,
no time range (billing is chosen by Hunter), and no database writes. It requires a domestic
egress proxy unless --allow-direct is explicitly passed.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

import httpx  # noqa: E402

from app.hunter import HunterQuotaError, encode_hunter_query, hunter_search  # noqa: E402

MAX_TOTAL = 5000
SYNTAXES = [
    ("SOCKS5 中国电信",
     'protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国电信"'),
    ("SOCKS5 中国联通",
     'protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国联通"'),
    ("SOCKS5 中国移动",
     'protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.isp="中国移动"'),
    ("SOCKS5 中国高频端口",
     'protocol=="socks5"&&protocol.banner="Method: 0x00 (No authentication)"&&ip.country="CN"&&ip.port_count<"2"&&ip.port>="5000"'),
    ("HTTP 开放代理 中国",
     'protocol=="http"&&protocol.banner="HTTP/1.1 200 Connection established"&&ip.country="CN"'),
    ("HTTP 开放代理 中国电信",
     'protocol=="http"&&protocol.banner="HTTP/1.1 200 Connection established"&&ip.country="CN"&&ip.isp="中国电信"'),
    ("HTTP 开放代理 中国联通",
     'protocol=="http"&&protocol.banner="HTTP/1.1 200 Connection established"&&ip.country="CN"&&ip.isp="中国联通"'),
]


async def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--key", default=os.environ.get("HUNTER_API_KEY", ""))
    parser.add_argument("--proxy", default=os.environ.get("HUNTER_PROXY", ""))
    parser.add_argument("--page-size", type=int, default=10)
    parser.add_argument("--gap", type=float, default=8.0)
    parser.add_argument("--allow-direct", action="store_true")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--syntax", action="append", default=[])
    args = parser.parse_args()
    if not args.key.strip():
        parser.error("--key / HUNTER_API_KEY is required")
    if not args.proxy.strip() and not args.allow_direct:
        parser.error("a domestic --proxy / HUNTER_PROXY is required (or --allow-direct)")

    items = [(label, syntax) for label, syntax in SYNTAXES if not args.syntax or syntax in args.syntax]
    results = []
    client_kwargs = {"timeout": httpx.Timeout(30.0, connect=10.0), "trust_env": False,
                     "follow_redirects": False}
    if args.proxy.strip():
        client_kwargs["proxy"] = args.proxy.strip()
    async with httpx.AsyncClient(**client_kwargs) as client:
        quota_exhausted = False
        for index, (label, syntax) in enumerate(items):
            row = {"label": label, "syntax": syntax,
                   "encoded": encode_hunter_query(syntax)}
            if index:
                await asyncio.sleep(max(0.0, args.gap))
            if quota_exhausted:
                row.update(total=None, returned=0, error="未验证：上游权益积分不足，未继续请求")
                results.append(row)
                continue
            try:
                payload = await hunter_search(
                    client, key=args.key.strip(), syntax=syntax, page=1,
                    page_size=max(1, min(50, args.page_size)),
                )
                row.update(total=payload["total"], returned=len(payload["arr"]), error="")
                if payload["total"] > MAX_TOTAL:
                    row["error"] = (
                        f"语法过宽，疑似未过滤代理特征：total={payload['total']} "
                        f"超过上限 {MAX_TOTAL}"
                    )
            except HunterQuotaError as exc:
                row.update(total=None, returned=0, error=str(exc))
                quota_exhausted = True
            except Exception as exc:  # noqa: BLE001 - report every failed syntax
                row.update(total=None, returned=0, error=str(exc))
            results.append(row)
            if not args.json:
                state = "OK" if row["error"] == "" else f"ERROR: {row['error']}"
                print(f"{label}\ttotal={row['total']}\treturned={row['returned']}\t{state}")
                print(f"  {syntax}")
    if args.json:
        print(json.dumps(results, ensure_ascii=False, indent=2))
    return 0 if all(row["error"] == "" and (row["total"] or 0) > 0 for row in results) else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
