"""Synchronize only endpoints named in an operator's explicit authorization inventory.

Source labels are provenance, never permission. No source fetch or Hunter call
belongs in this service; an empty inventory never means the entire pool.
"""
from __future__ import annotations

import asyncio
import ipaddress
import re

from app.proxy_pool import manual_proxy_url, parse_proxy_url
from app.proxy_sources.service import ProxySourceService

MAX_INVENTORY_BYTES = 1_000_000


class InvalidInventory(ValueError):
    """Only locally generated validation messages may reach an API response."""


def parse_inventory(data: object) -> tuple[str, list[dict], int]:
    if not isinstance(data, dict) or set(data) != {"mode", "nodes"}:
        raise InvalidInventory("仅允许 mode 与 nodes 字段；必须提供逐节点授权清单")
    mode = data["mode"]
    if mode not in ("add", "recheck"):
        raise InvalidInventory("mode 须为 add（仅新增）或 recheck（仅复查已有节点）")
    nodes = data["nodes"]
    if not isinstance(nodes, list) or len(nodes) > 1000:
        raise InvalidInventory("nodes 须为最多 1000 条的数组")
    unique: dict[str, dict] = {}
    for index, node in enumerate(nodes, 1):
        prefix = f"第 {index} 项："
        if not isinstance(node, dict) or set(node) != {"proxy_url", "authorization", "sources"}:
            raise InvalidInventory(prefix + "须提供 proxy_url、authorization 与 sources")
        authorization = node["authorization"]
        if (not isinstance(authorization, dict) or set(authorization) != {"basis", "reference"}
                or authorization["basis"] not in ("owned", "permission")
                or not isinstance(authorization["reference"], str)
                or not 1 <= len(authorization["reference"].strip()) <= 240):
            raise InvalidInventory(prefix + "须逐节点声明 owned / permission 及有效权属或授权记录 reference")
        sources = node["sources"]
        if (not isinstance(sources, list) or not 1 <= len(sources) <= 10
                or any(not isinstance(s, str) or not re.fullmatch(r"[\w.:/-]{1,80}", s) for s in sources)):
            raise InvalidInventory(prefix + "sources 须含 1–10 个来源标签（字母、数字、下划线、点、冒号、斜线或短横线）")
        try:
            if not isinstance(node["proxy_url"], str) or len(node["proxy_url"]) > 2048:
                raise ValueError()
            parsed = parse_proxy_url(node["proxy_url"])
            try:
                parsed["host"] = str(ipaddress.ip_address(parsed["host"]))
            except ValueError:
                pass  # Explicit operator hostnames remain valid.
            # Match the pool's existing SOCKS5 alias deduplication contract.
            if parsed["scheme"] == "socks5h":
                parsed["scheme"] = "socks5"
            url = manual_proxy_url(parsed)
        except (ValueError, UnicodeError):
            raise InvalidInventory(prefix + "代理地址或端口无效") from None
        if url not in unique:
            unique[url] = {"url": url, "scheme": parsed["scheme"], "endpoint_key": url, "sources": []}
        unique[url]["sources"] = sorted(set(unique[url]["sources"]) | set(sources))
    return mode, list(unique.values()), len(nodes) - len(unique)


async def sync_inventory(repo, data: object) -> dict:
    mode, nodes, duplicates = parse_inventory(data)
    summary = {"mode": mode, "requested": len(nodes) + duplicates, "unique": len(nodes),
               "duplicate": duplicates, "added": 0, "existing": 0, "checked": 0,
               "ok": 0, "failed": 0, "skipped": 0, "missing": 0, "errors": []}
    service = ProxySourceService(repo)
    try:
        # The lookup is by exact canonical endpoints, never by source label,
        # current page, all imported nodes, or an omitted/empty ids argument.
        rows = [dict(row) for row in await repo.proxy_inventory_nodes([n["url"] for n in nodes])]
        existing = {row["endpoint_key"] for row in rows}
        summary["existing"] = len(existing)
        if mode == "add":
            new = [node for node in nodes if node["url"] not in existing]

            async def observed(result):
                summary["checked"] += 1
                summary["ok"] += int(result.global_ok)
                summary["failed"] += int(not result.global_ok)

            if new:
                saved = await service.ingest_candidates(new, "manual", on_result=observed)
                summary["added"] = sum(bool(row["added"]) for row in saved)
                summary["skipped"] = len(new) - summary["checked"]
        else:
            summary["missing"] = len(nodes) - len(existing)
            if rows:
                result = await service.probe_nodes(rows)
                summary.update(ok=result["ok"], failed=result["failed"], skipped=result["skipped"],
                               checked=result["ok"] + result["failed"])
        # Provenance is additive; keep existing health, credentials and tags.
        if nodes:
            await repo.link_proxy_inventory_sources(nodes)
        summary["status"] = "partial" if summary["failed"] or summary["missing"] else "succeeded"
    except asyncio.CancelledError:
        raise
    except Exception:
        # Upstream/DB exceptions can reflect credential-bearing URLs. Persist
        # only safe feedback; a partial write is safe to submit again.
        summary["status"] = "failed"
        summary["errors"] = ["授权清单更新未完成；已保存结果保留，可重试同一清单"]
    if summary["failed"]:
        summary["errors"].append("部分清单节点未通过既有检测，未作为新增可用节点入池")
    summary["message"] = ("空清单：未新增、复查或删除任何节点" if not nodes else
                          "仅处理本次授权清单中的持久池节点；未采集免费渠道或 Hunter，未删除清单外节点")
    run = await repo.record_proxy_inventory_run(summary)
    return {**summary, "run_id": str(run["id"])}
