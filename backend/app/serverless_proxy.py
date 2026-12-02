from __future__ import annotations

import asyncio
import json
import time
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlsplit, urlunsplit

import httpx

from app.models import ServerlessProxyNodeView, ServerlessProxyTestResponse, ServerlessProxyView
from app.settings import settings

TEST_TARGET = "https://www.baidu.com/robots.txt"
DEFAULT_FUNCTION_NAME = "asset-workbench-seamoon"
ALIYUN_DEFAULT_REGION = "cn-hangzhou"
TENCENT_DEFAULT_REGION = "ap-guangzhou"
ALIYUN_MANAGED_REGIONS = {
    "cn-hangzhou", "cn-shanghai", "cn-qingdao", "cn-beijing", "cn-zhangjiakou",
    "cn-huhehaote", "cn-shenzhen", "cn-chengdu", "cn-hongkong",
}
TENCENT_MANAGED_REGIONS = {
    "ap-guangzhou", "ap-shanghai", "ap-beijing", "ap-chengdu", "ap-nanjing", "ap-hongkong",
}


class ServerlessProxyError(RuntimeError):
    pass


def managed_cloud_target(provider: str | None, region: str | None = None, function_name: str | None = None) -> tuple[str, str, str]:
    raw = str(provider or "").strip().lower()
    if raw == "tencent":
        next_provider = "tencent"
        allowed = TENCENT_MANAGED_REGIONS
        fallback_region = TENCENT_DEFAULT_REGION
    elif raw in {"", "aliyun"}:
        next_provider = "aliyun"
        allowed = ALIYUN_MANAGED_REGIONS
        fallback_region = ALIYUN_DEFAULT_REGION
    else:
        next_provider = raw
        allowed = set()
        fallback_region = str(region or "").strip()
    next_region = str(region or "").strip()
    if next_region not in allowed:
        next_region = fallback_region
    next_name = str(function_name or "").strip() or DEFAULT_FUNCTION_NAME
    return next_provider, next_region, next_name


def _row(config: dict[str, Any]) -> dict[str, Any]:
    return dict(config.get("serverless_proxy") or config)


def _json_nodes(row: dict[str, Any]) -> list[dict[str, Any]]:
    value = row.get("nodes") or []
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            value = []
    if not isinstance(value, list):
        return []
    return [dict(item) for item in value if isinstance(item, dict)]


def _node_id(row: dict[str, Any]) -> str:
    provider = str(row.get("provider") or "aliyun")
    region = str(row.get("region") or (TENCENT_DEFAULT_REGION if provider == "tencent" else ALIYUN_DEFAULT_REGION))
    function_name = str(row.get("function_name") or DEFAULT_FUNCTION_NAME)
    return str(row.get("id") or f"{provider}:{region}:{function_name}")


def _normalise_node(row: dict[str, Any]) -> dict[str, Any]:
    node = dict(row)
    node["id"] = _node_id(node)
    node["enabled"] = bool(node.get("enabled"))
    provider = str(node.get("provider") or "aliyun")
    node["provider"] = provider
    node["endpoint"] = str(node.get("endpoint") or "").strip()
    node["region"] = str(node.get("region") or (TENCENT_DEFAULT_REGION if provider == "tencent" else ALIYUN_DEFAULT_REGION))
    node["function_name"] = str(node.get("function_name") or DEFAULT_FUNCTION_NAME)
    node["image_uri"] = str(node.get("image_uri") or "")
    node["access_key_id"] = str(node.get("access_key_id") or "")
    node["access_key_secret"] = str(node.get("access_key_secret") or "")
    node["insecure_skip_verify"] = bool(node.get("insecure_skip_verify"))
    node["deployment_id"] = str(node.get("deployment_id") or "")
    node["status"] = str(node.get("status") or ("ready" if node["endpoint"] else "not_configured"))
    node["last_error"] = str(node.get("last_error") or "")
    node["latency_ms"] = int(node["latency_ms"]) if node.get("latency_ms") is not None else None
    node["failure_count"] = int(node.get("failure_count") or 0)
    node["auto_managed"] = bool(node.get("auto_managed"))
    return node


def pool_nodes(config: dict[str, Any]) -> list[dict[str, Any]]:
    """Return persisted pool nodes, with a backwards-compatible legacy node."""
    row = _row(config)
    raw_nodes = _json_nodes(row)
    nodes = [_normalise_node(item) for item in raw_nodes]
    primary_id = f"{row.get('provider') or 'aliyun'}:{row.get('region') or 'cn-hangzhou'}:{row.get('function_name') or 'asset-workbench-seamoon'}"
    # Nodes created by the earlier auto-scaler predate the explicit marker.
    # Infer only non-primary deployed nodes as recyclable; the configured
    # primary node is always retained and user-added/custom nodes are never
    # automatically destroyed.
    for raw, node in zip(raw_nodes, nodes, strict=True):
        if "auto_managed" not in raw:
            node["auto_managed"] = bool(
                node.get("deployment_id") and node["id"] != primary_id
            )
    if nodes:
        return nodes
    if str(row.get("endpoint") or "").strip():
        return [_normalise_node(row)]
    return []


def upsert_pool_node(config: dict[str, Any], node: dict[str, Any]) -> list[dict[str, Any]]:
    incoming = _normalise_node(node)
    nodes = pool_nodes(config)
    replaced = False
    result: list[dict[str, Any]] = []
    for item in nodes:
        if item["id"] == incoming["id"]:
            result.append({**item, **incoming})
            replaced = True
        else:
            result.append(item)
    if not replaced:
        result.append(incoming)
    return result


def remove_pool_node(config: dict[str, Any], node_id: str) -> tuple[dict[str, Any] | None, list[dict[str, Any]]]:
    nodes = pool_nodes(config)
    removed = next((item for item in nodes if item["id"] == node_id), None)
    return removed, [item for item in nodes if item["id"] != node_id]


def manual_proxy_url(row: dict[str, Any]) -> str:
    scheme = str(row.get("scheme") or "http").strip().lower()
    host = str(row.get("host") or "").strip()
    port = int(row.get("port") or 0)
    username = str(row.get("username") or "")
    password = str(row.get("password") or "")
    if not host or not port:
        return ""
    auth = ""
    if username or password:
        auth = f"{quote(username, safe='')}:{quote(password, safe='')}@"
    return urlunsplit((scheme, f"{auth}{host}:{port}", "", "", ""))


def manual_proxy_urls(config: dict[str, Any]) -> list[str]:
    urls: list[str] = []
    # Runtime config contains both ``serverless_proxy`` and ``manual_proxies``.
    # _row() intentionally unwraps the former, so do not use it here or the
    # manual pool would silently disappear from real query execution.
    values = config.get("manual_proxies") if "manual_proxies" in config else _row(config).get("manual_proxies")
    values = values or []
    if not isinstance(values, list):
        return urls
    for item in values:
        if not isinstance(item, dict) or not item.get("enabled") or item.get("status") != "ready":
            continue
        value = manual_proxy_url(item)
        if value and value not in urls:
            urls.append(value)
    return urls


def selected_proxy_pool(config: dict[str, Any]) -> str:
    """Return the operator-selected ICP/business proxy pool.

    The query page is the only place that chooses among cloud, custom HTTP
    proxies, or direct. Settings pages only store credentials and nodes.
    Missing cloud/manual capacity falls through to unused instead of silently
    substituting the other proxy pool.
    """
    mode = str(config.get("proxy_pool") or _row(config).get("proxy_pool") or "cloud").strip().lower()
    if mode not in {"cloud", "manual", "direct"}:
        mode = "cloud"
    if mode == "direct":
        return "none"
    if mode == "manual":
        return "manual" if manual_proxy_urls(config) else "none"
    return "cloud" if _gateway_endpoints(config, force_enabled=True) else "none"


def _manual_or_cloud_routes(config: dict[str, Any], cloud_route: str) -> list[str]:
    # Never mix SeaMoon tunnels and raw HTTP proxies in one query.
    pool = selected_proxy_pool(config)
    if pool == "cloud":
        return [cloud_route] if cloud_route and _gateway_endpoints(config, force_enabled=True) else []
    if pool == "manual":
        return manual_proxy_urls(config)
    return []


def active_proxy_urls(config: dict[str, Any]) -> list[str]:
    return _manual_or_cloud_routes(config, settings.serverless_proxy_url)


def miit_proxy_urls(config: dict[str, Any]) -> list[str]:
    return _manual_or_cloud_routes(config, settings.serverless_proxy_miit_url)


def _gateway_endpoints(config: dict[str, Any], *, force_enabled: bool = False) -> list[str]:
    row = _row(config)
    endpoints: list[str] = []
    for node in pool_nodes(row):
        if not node["endpoint"]:
            continue
        if node["status"] == "error" and not force_enabled:
            continue
        if not force_enabled and not node["enabled"] and node["status"] != "ready":
            continue
        if node["endpoint"] not in endpoints:
            endpoints.append(node["endpoint"])
    if not endpoints and str(row.get("endpoint") or "").strip():
        endpoints.append(str(row["endpoint"]).strip())
    return endpoints


def serverless_proxy_view(config: dict[str, Any]) -> ServerlessProxyView:
    row = _row(config)
    nodes = pool_nodes(row)
    views = [
        ServerlessProxyNodeView(
            id=node["id"],
            enabled=node["enabled"],
            provider=node["provider"],
            endpoint=node["endpoint"],
            region=node["region"],
            function_name=node["function_name"],
            image_uri=node["image_uri"],
            access_key_id=node["access_key_id"],
            has_access_key_secret=bool(node["access_key_secret"]),
            insecure_skip_verify=node["insecure_skip_verify"],
            deployment_id=node["deployment_id"],
            status=node["status"],
            last_error=node["last_error"],
            latency_ms=node["latency_ms"],
            failure_count=node["failure_count"],
            auto_managed=node["auto_managed"],
            updated_at=node.get("updated_at"),
        )
        for node in nodes
    ]
    return ServerlessProxyView(
        enabled=bool(row.get("enabled")),
        provider=str(row.get("provider") or "aliyun"),
        endpoint=str(row.get("endpoint") or ""),
        region=str(row.get("region") or "cn-hangzhou"),
        function_name=str(row.get("function_name") or "asset-workbench-seamoon"),
        image_uri=str(row.get("image_uri") or ""),
        access_key_id=str(row.get("access_key_id") or ""),
        has_access_key_secret=bool(str(row.get("access_key_secret") or "")),
        insecure_skip_verify=bool(row.get("insecure_skip_verify")),
        deployment_id=str(row.get("deployment_id") or ""),
        status=str(row.get("status") or "not_configured"),
        last_error=str(row.get("last_error") or ""),
        local_proxy_url=settings.serverless_proxy_url,
        updated_at=row.get("updated_at"),
        nodes=views,
    )


def active_proxy_url(config: dict[str, Any]) -> str:
    values = active_proxy_urls(config)
    return values[0] if values else ""


def miit_proxy_url(config: dict[str, Any]) -> str:
    values = miit_proxy_urls(config)
    return values[0] if values else ""


def validate_saved_config(config: dict[str, Any]) -> None:
    row = _row(config)
    endpoint = str(row.get("endpoint") or "").strip()
    if row.get("enabled") and not endpoint and not _gateway_endpoints({**row, "enabled": True}):
        raise ServerlessProxyError("启用云函数代理前，请先填写函数地址或完成云端部署")
    for candidate in [endpoint, *[node["endpoint"] for node in pool_nodes(row)]]:
        if not candidate:
            continue
        parsed = urlsplit(candidate)
        if parsed.scheme.lower() not in {"http", "https", "ws", "wss"} or not parsed.netloc:
            raise ServerlessProxyError("云函数地址必须是有效的 HTTP(S) 或 WebSocket 地址")


def validate_deploy_config(config: dict[str, Any]) -> None:
    row = config["serverless_proxy"] if isinstance(config.get("serverless_proxy"), dict) else config
    provider, region, function_name = managed_cloud_target(
        row.get("provider"), row.get("region"), row.get("function_name")
    )
    row["provider"] = provider
    row["region"] = region
    row["function_name"] = function_name
    if provider not in {"aliyun", "tencent"}:
        raise ServerlessProxyError("其他云仅支持接入已部署的函数地址")
    if not str(row.get("access_key_id") or "").strip() or not str(row.get("access_key_secret") or "").strip():
        raise ServerlessProxyError("部署云函数需要 AccessKey ID 和 AccessKey Secret")


async def configure_gateway(config: dict[str, Any], *, force_enabled: bool | None = None) -> None:
    row = _row(config)
    enabled = bool(row.get("enabled")) if force_enabled is None else force_enabled
    # ``force_enabled`` controls whether the gateway itself is enabled. It
    # must not implicitly admit disabled/error pool nodes. Only an explicit
    # ``True`` (used by the single-node warm-up probe) may bypass node health
    # filtering.
    endpoints = _gateway_endpoints(row, force_enabled=force_enabled is True)
    payload = {
        "enabled": enabled and bool(endpoints),
        "endpoint": endpoints[0] if endpoints else str(row.get("endpoint") or "").strip(),
        "endpoints": endpoints,
        "insecure_skip_verify": bool(row.get("insecure_skip_verify")),
    }
    try:
        async with httpx.AsyncClient(timeout=5.0, trust_env=False) as client:
            response = await client.put(f"{settings.serverless_proxy_admin_url.rstrip('/')}/config", json=payload)
            response.raise_for_status()
    except Exception as exc:
        if enabled:
            raise ServerlessProxyError(f"本地 SeaMoon 网关不可用：{exc}") from exc


async def configure_gateway_for_active_route(config: dict[str, Any]) -> None:
    """Configure SeaMoon only when the query page selected the cloud route.

    Settings pages no longer choose the query route. Direct and custom HTTP
    proxies must not depend on the local SeaMoon admin socket.
    """
    if selected_proxy_pool(config) != "cloud":
        return
    await configure_gateway(config, force_enabled=True)


async def test_serverless_proxy(
    config: dict[str, Any], *, restore_gateway: bool = True
) -> ServerlessProxyTestResponse:
    row = _row(config)
    validate_saved_config({**row, "enabled": True})
    nodes = pool_nodes(row)
    endpoint_nodes = [node for node in nodes if node.get("endpoint")]
    if not endpoint_nodes and str(row.get("endpoint") or "").strip():
        endpoint_nodes = [_normalise_node(row)]
    if not endpoint_nodes:
        raise ServerlessProxyError("没有可测试的云函数节点")
    verify = not bool(row.get("insecure_skip_verify"))
    endpoint_label = ", ".join(node["endpoint"] for node in endpoint_nodes)
    latencies: list[int] = []
    failures: list[str] = []
    try:
        for node in endpoint_nodes:
            endpoint = node["endpoint"]
            await configure_gateway(
                {**row, "endpoint": endpoint, "nodes": [{**node, "enabled": True}]},
                force_enabled=True,
            )
            last_error: Exception | None = None
            # Newly created FC triggers can return 412 while propagating or
            # warming. Use a bounded warm-up window before marking a node bad.
            for attempt in range(5):
                started = time.monotonic()
                timeout = httpx.Timeout(20.0, connect=15.0, read=20.0, write=20.0, pool=5.0)
                try:
                    async with httpx.AsyncClient(
                        proxy=settings.serverless_proxy_url,
                        timeout=timeout,
                        follow_redirects=True,
                        trust_env=False,
                        verify=verify,
                    ) as client:
                        response = await client.get(TEST_TARGET)
                        response.raise_for_status()
                    latencies.append(max(0, round((time.monotonic() - started) * 1000)))
                    last_error = None
                    break
                except Exception as exc:  # noqa: BLE001 - cold starts can fail transiently
                    last_error = exc
                    if attempt < 4:
                        await asyncio.sleep(min(8, 2 * (attempt + 1)))
            if last_error is not None:
                failures.append(f"{node['region']}：{last_error}")

        if not latencies:
            detail = failures[0] if failures else "云函数代理未返回有效响应"
            raise ServerlessProxyError(detail)
        return ServerlessProxyTestResponse(
            latency_ms=round(sum(latencies) / len(latencies)),
            endpoint=endpoint_label,
            target=TEST_TARGET,
            tested_nodes=len(endpoint_nodes),
            successful_nodes=len(latencies),
        )
    except ServerlessProxyError:
        raise
    except Exception as exc:
        raise ServerlessProxyError(f"云函数代理测试失败：{exc}") from exc
    finally:
        if restore_gateway:
            # Restore the saved active pool, not the probe bypass mode. A
            # normal health test must never re-admit disabled/error nodes.
            await configure_gateway(row)


async def run_cloud_operation(action: str, config: dict[str, Any]) -> dict[str, str]:
    row = _row(config)
    validate_deploy_config(row)
    binary = Path(settings.seamoon_core_binary)
    if not binary.is_file():
        raise ServerlessProxyError(f"SeaMoon 核心程序不存在：{binary}")
    payload = {
        "provider": row["provider"],
        "access_key_id": row["access_key_id"],
        "access_key_secret": row["access_key_secret"],
        "region": row["region"],
        "function_name": row["function_name"],
        "image_uri": row.get("image_uri") or "",
        "deployment_id": row.get("deployment_id") or "",
    }
    process = await asyncio.create_subprocess_exec(
        str(binary), "cloud", action,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, stderr = await asyncio.wait_for(
            process.communicate(json.dumps(payload).encode()),
            timeout=150 if action == "deploy" else 60,
        )
    except TimeoutError as exc:
        process.kill()
        await process.wait()
        raise ServerlessProxyError("云平台操作超时") from exc
    if process.returncode != 0:
        message = stderr.decode(errors="replace").strip().splitlines()
        detail = message[-1] if message else "未知错误"
        detail = detail.removeprefix("error: ")
        raise ServerlessProxyError(f"云平台操作失败：{detail}")
    try:
        result = json.loads(stdout)
    except ValueError as exc:
        raise ServerlessProxyError("SeaMoon 核心程序返回了无效结果") from exc
    if not isinstance(result, dict):
        raise ServerlessProxyError("SeaMoon 核心程序返回了无效结果")
    return {str(key): str(value) for key, value in result.items() if value is not None}


_AUTO_SCALE_LOCK = asyncio.Lock()


def desired_icp_node_count(company_count: int) -> int:
    """Return the bounded cloud-node target for an ICP workload.

    The default budget is deliberately conservative: five logical ICP requests
    per node, a 160-company safety allowance per five-minute target window, and
    a hard cap of eight nodes to avoid unbounded cloud spend.
    """
    count = max(1, int(company_count or 0))
    target_seconds = max(60, int(settings.icp_target_seconds))
    base_per_node = max(1, int(settings.icp_auto_scale_companies_per_node))
    per_node = max(1, round(base_per_node * target_seconds / 300))
    max_nodes = max(1, int(settings.icp_auto_scale_max_nodes))
    return min(max_nodes, max(1, (count + per_node - 1) // per_node))


def _auto_scale_regions(provider: str | None = None) -> list[str]:
    next_provider = str(provider or "aliyun").strip().lower()
    source = settings.icp_auto_scale_tencent_regions if next_provider == "tencent" else settings.icp_auto_scale_regions
    values = [str(item).strip() for item in str(source).split(",")]
    excluded = {
        str(item).strip()
        for item in str(settings.icp_auto_scale_excluded_regions).split(",")
        if str(item).strip()
    }
    return list(dict.fromkeys(item for item in values if item and item not in excluded))


def _replica_function_name(base: str, replica: int) -> str:
    name = str(base or "asset-workbench-seamoon").strip() or "asset-workbench-seamoon"
    if replica <= 1:
        return name
    return f"{name}-r{replica}"


def _auto_scale_candidates(
    nodes: list[dict[str, Any]],
    provider: str,
    base_function: str,
    need: int,
) -> list[dict[str, str]]:
    """Choose unused regions first, then same-region replicas, then error retries.

    Aliyun FC can already spawn multiple containers for one function. Extra
    functions are only created when the platform-level node pool is short, and
    they no longer require a brand-new region.
    """
    if need <= 0:
        return []
    regions = _auto_scale_regions(provider)
    existing_ids = {str(node.get("id")) for node in nodes}
    ready_regions = {
        str(node.get("region"))
        for node in nodes
        if node.get("enabled")
        and node.get("status") == "ready"
        and node.get("endpoint")
        and str(node.get("region")) in regions
    }
    candidates: list[dict[str, str]] = []
    seen: set[str] = set()

    def add(region: str, function_name: str) -> bool:
        node_id = f"{provider}:{region}:{function_name}"
        if node_id in existing_ids or node_id in seen:
            return False
        seen.add(node_id)
        candidates.append({"region": region, "function_name": function_name})
        return True

    for region in regions:
        if len(candidates) >= need:
            return candidates
        add(region, _replica_function_name(base_function, 1))

    replica = 2
    while len(candidates) < need and replica <= 8:
        ordered = [region for region in regions if region in ready_regions]
        ordered.extend(region for region in regions if region not in ready_regions)
        progressed = False
        for region in ordered:
            if len(candidates) >= need:
                break
            if add(region, _replica_function_name(base_function, replica)):
                progressed = True
        if not progressed:
            break
        replica += 1

    if len(candidates) < need:
        for node in nodes:
            if len(candidates) >= need:
                break
            if node.get("status") != "error" or str(node.get("region")) not in regions:
                continue
            node_id = str(node.get("id") or "")
            if not node_id or node_id in seen:
                continue
            seen.add(node_id)
            candidates.append({
                "region": str(node.get("region")),
                "function_name": str(node.get("function_name") or base_function),
            })
    return candidates[:need]


def _health_url(endpoint: str) -> str:
    parsed = urlsplit(str(endpoint or "").strip())
    if not parsed.scheme or not parsed.netloc:
        return ""
    return urlunsplit((parsed.scheme, parsed.netloc, "/_health", "", ""))


async def prewarm_cloud_nodes(config: dict[str, Any]) -> dict[str, Any]:
    """Wake ready FC instances before the first ICP page request.

    Custom-container functions scale to zero. A 5-10s WebSocket handshake during
    the first ICP page is enough to burn the company budget, so poke ``/_health``
    on every ready endpoint first. Failures stay isolated; the query still runs.
    """
    row = _row(config)
    if selected_proxy_pool(config) != "cloud":
        return {"warmed": 0, "failed": 0, "errors": []}
    nodes = [
        node
        for node in pool_nodes(row)
        if node.get("enabled") and node.get("status") == "ready" and node.get("endpoint")
    ]
    if not nodes:
        return {"warmed": 0, "failed": 0, "errors": []}

    timeout = httpx.Timeout(20.0, connect=15.0, read=20.0, write=10.0, pool=5.0)
    verify = not bool(row.get("insecure_skip_verify"))

    async def ping(node: dict[str, Any]) -> str | None:
        url = _health_url(str(node.get("endpoint") or ""))
        if not url:
            return f"{node.get('region') or node.get('id')}：函数地址无效"
        try:
            async with httpx.AsyncClient(timeout=timeout, follow_redirects=True, trust_env=False, verify=verify) as client:
                response = await client.get(url)
            if response.status_code >= 500:
                return f"{node.get('region') or node.get('id')}：HTTP {response.status_code}"
            return None
        except Exception as exc:  # noqa: BLE001 - prewarm must not block ICP
            return f"{node.get('region') or node.get('id')}：{exc}"

    details = await asyncio.gather(*(ping(node) for node in nodes))
    errors = [item for item in details if item]
    return {"warmed": len(nodes) - len(errors), "failed": len(errors), "errors": errors}


async def ensure_icp_node_pool(repo: Any, company_count: int) -> dict[str, Any]:
    """Best-effort provision enough mainland cloud nodes for an ICP workload.

    Provisioning is idempotent by ``provider:region:function_name``. Existing
    traffic is never disabled when a new region fails; the caller can continue
    with the healthy subset and record the scale-up failure separately.
    """
    runtime = await repo.get_runtime_config()
    row = _row(runtime)
    provider = str(row.get("provider") or "aliyun")
    if provider not in {"aliyun", "tencent"}:
        return {"target": 0, "ready": 0, "deployed": 0, "errors": []}
    # A ready manual proxy is an explicit single-route choice. Do not create
    # cloud resources that the current route policy will not use.
    if selected_proxy_pool(runtime) != "cloud":
        return {"target": 0, "ready": 0, "deployed": 0, "errors": ["当前未使用云函数代理池，跳过自动扩容"]}

    async with _AUTO_SCALE_LOCK:
        runtime = await repo.get_runtime_config()
        row = _row(runtime)
        nodes = pool_nodes(row)
        ready = [
            node for node in nodes
            if node.get("enabled") and node.get("status") == "ready"
            and node.get("endpoint")
        ]
        target = desired_icp_node_count(company_count)
        if len(ready) >= target:
            return {"target": target, "ready": len(ready), "deployed": 0, "errors": []}

        provider = str(row.get("provider") or "aliyun")
        function_name = str(row.get("function_name") or "asset-workbench-seamoon")
        need = max(0, target - len(ready))
        candidates = _auto_scale_candidates(nodes, provider, function_name, need)
        if not candidates:
            return {
                "target": target,
                "ready": len(ready),
                "deployed": 0,
                "errors": ["没有更多可用的云函数节点候选"],
            }

        semaphore = asyncio.Semaphore(2)
        probe_lock = asyncio.Lock()

        async def deploy_candidate(candidate: dict[str, str]) -> tuple[dict[str, Any] | None, str | None]:
            region = candidate["region"]
            candidate_function = candidate["function_name"]
            node: dict[str, Any] | None = None
            async with semaphore:
                config = {
                    **row,
                    "provider": provider,
                    "region": region,
                    "function_name": candidate_function,
                    "image_uri": str(row.get("image_uri") or ""),
                    "access_key_id": str(row.get("access_key_id") or ""),
                    "access_key_secret": str(row.get("access_key_secret") or ""),
                    "deployment_id": "",
                }
                try:
                    result = await run_cloud_operation("deploy", config)
                    endpoint = str(result.get("endpoint") or "").strip()
                    if not endpoint:
                        raise ServerlessProxyError("云平台未返回函数地址")
                    node = {
                        "id": f"{provider}:{region}:{candidate_function}",
                        "enabled": False,
                        "provider": provider,
                        "endpoint": endpoint,
                        "region": region,
                        "function_name": candidate_function,
                        "image_uri": config["image_uri"],
                        "access_key_id": config["access_key_id"],
                        "access_key_secret": config["access_key_secret"],
                        "insecure_skip_verify": bool(row.get("insecure_skip_verify")),
                        "deployment_id": str(result.get("deployment_id") or ""),
                        "status": "deployed",
                        "last_error": "",
                        "latency_ms": None,
                        "failure_count": 0,
                        "auto_managed": True,
                    }
                    # Gateway configuration is shared, so probe nodes one at a
                    # time. A node is not admitted to ICP traffic until the
                    # WebSocket handshake succeeds.
                    async with probe_lock:
                        await test_serverless_proxy(
                            {**row, "enabled": True, "endpoint": endpoint, "nodes": [node]},
                            # The caller restores the complete healthy pool
                            # after all probes. Restoring a single probe node
                            # here would temporarily divert live ICP traffic
                            # to that node while auto-scaling runs.
                            restore_gateway=False,
                        )
                    node["enabled"] = True
                    node["status"] = "ready"
                    return node, None
                except Exception as exc:  # noqa: BLE001 - preserve healthy pool
                    if node is not None:
                        node["enabled"] = False
                        node["status"] = "error"
                        node["last_error"] = str(exc)
                        return node, f"{region}/{candidate_function}：{exc}"
                    return None, f"{region}/{candidate_function}：{exc}"

        outcomes = await asyncio.gather(*(deploy_candidate(item) for item in candidates))
        errors = [error for _, error in outcomes if error]
        # Persist failed probes for observability and future repair attempts,
        # but only admit nodes that actually passed warm-up to the gateway.
        # Previously every returned node (including ``status=error``) was
        # passed to ``configure_gateway(..., force_enabled=True)``. That made
        # the gateway round-robin through dead 502 endpoints on every ICP
        # connection, adding a 5-second WebSocket handshake timeout per bad
        # region and making the healthy pool look much slower than it was.
        returned_nodes = [node for node, _ in outcomes if node is not None]
        ready_added = [
            node for node in returned_nodes
            if node.get("enabled") and node.get("status") == "ready"
        ]
        for node in returned_nodes:
            nodes = upsert_pool_node(row | {"nodes": nodes}, node)

        if returned_nodes:
            payload = {
                **row,
                "enabled": True,
                "endpoint": str(row.get("endpoint") or returned_nodes[0]["endpoint"]),
                "nodes": nodes,
            }
            await repo.update_serverless_proxy(payload)
            if ready_added:
                await repo.set_serverless_proxy_status("ready", enabled=True)
            # Do not force disabled/error nodes into the active gateway
            # endpoint list. The persisted node status is the source of truth
            # for routing after an auto-scale attempt.
            await configure_gateway(await repo.get_runtime_config())

        return {
            "target": target,
            "ready": len(ready) + len(ready_added),
            "deployed": len(ready_added),
            "errors": errors,
        }


async def release_icp_node_pool(repo: Any, company_count: int = 0) -> dict[str, Any]:
    """Remove only idle, platform-managed surplus nodes.

    The configured primary node and any node without ``auto_managed`` are
    intentionally preserved. This makes automatic cost reduction safe for
    manually deployed or externally managed functions. Callers invoke this
    only between ICP batches, when no page request is using the old pool.
    """
    runtime = await repo.get_runtime_config()
    row = _row(runtime)
    provider = str(row.get("provider") or "aliyun")
    if provider not in {"aliyun", "tencent"}:
        return {"target": 0, "ready": 0, "removed": 0, "errors": []}
    if selected_proxy_pool(runtime) != "cloud":
        return {"target": 0, "ready": 0, "removed": 0, "errors": ["当前未使用云函数代理池，跳过自动缩容"]}

    async with _AUTO_SCALE_LOCK:
        runtime = await repo.get_runtime_config()
        row = _row(runtime)
        nodes = pool_nodes(row)
        ready = [
            node for node in nodes
            if node.get("enabled") and node.get("status") == "ready" and node.get("endpoint")
        ]
        target = desired_icp_node_count(company_count)
        surplus = max(0, len(ready) - target)
        candidates = [
            node for node in ready
            if node.get("auto_managed") and node.get("deployment_id")
        ]
        if surplus <= 0 or not candidates:
            return {"target": target, "ready": len(ready), "removed": 0, "errors": []}

        # Retain the oldest/primary-like managed nodes first and remove the
        # newest surplus regions. Never remove more than the calculated excess.
        candidates = list(reversed(candidates))[:surplus]
        errors: list[str] = []
        removed = 0
        for node in candidates:
            try:
                await run_cloud_operation("destroy", node)
            except Exception as exc:  # noqa: BLE001 - preserve service capacity
                errors.append(f"{node.get('region') or node.get('id')}：{exc}")
                continue
            nodes = [item for item in nodes if item.get("id") != node.get("id")]
            removed += 1

        if removed:
            healthy = [
                node for node in nodes
                if node.get("enabled") and node.get("status") == "ready" and node.get("endpoint")
            ]
            primary_id = f"{row.get('provider') or 'aliyun'}:{row.get('region') or 'cn-hangzhou'}:{row.get('function_name') or 'asset-workbench-seamoon'}"
            primary = next((node for node in healthy if node.get("id") == primary_id), None)
            payload = {
                **row,
                "nodes": nodes,
                "endpoint": (primary or (healthy[0] if healthy else {})).get("endpoint", row.get("endpoint") or ""),
                "enabled": bool(row.get("enabled")) and bool(healthy),
                "status": "ready" if healthy else "configured",
            }
            await repo.update_serverless_proxy(payload)
            await configure_gateway(await repo.get_runtime_config())

        return {
            "target": target,
            "ready": max(0, len(ready) - removed),
            "removed": removed,
            "errors": errors,
        }
