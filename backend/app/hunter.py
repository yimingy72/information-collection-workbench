"""Hunter (qianxin) OpenAPI helpers for the managed proxy pool.

Only the free-points search path is used: requests must not carry
``start_time`` / ``end_time``, otherwise Hunter bills the paid equity points
and free accounts get the ``40204`` error even though daily free points remain.
"""
from __future__ import annotations

import base64
import ipaddress
from typing import Any
from urllib.parse import quote

import httpx

HUNTER_SEARCH_URL = "https://hunter.qianxin.com/openApi/search"
HUNTER_USER_INFO_URL = "https://hunter.qianxin.com/openApi/userInfo"
HUNTER_DEFAULT_PAGE_SIZE = 10
HUNTER_MAX_PAGE_SIZE = 50


class HunterError(RuntimeError):
    """Readable Hunter failure that can be shown in the UI."""


class HunterQuotaError(HunterError):
    """Hunter reported 40204: the paid equity points are exhausted."""


def encode_hunter_query(syntax: str) -> str:
    """Return the URL-safe base64 value, URL encoded exactly once."""
    value = str(syntax or "").strip()
    if not value:
        raise ValueError("Hunter 查询语法不能为空")
    encoded = base64.urlsafe_b64encode(value.encode("utf-8")).decode("ascii")
    return quote(encoded, safe="")


def decode_hunter_query(value: str) -> str:
    return base64.urlsafe_b64decode(value.encode("ascii")).decode("utf-8")


def mask_hunter_key(key: str) -> str:
    key = str(key or "").strip()
    if not key:
        return ""
    return f"****{key[-4:]}" if len(key) > 4 else "****"


def _error_message(payload: dict[str, Any]) -> str:
    for name in ("message", "msg", "error"):
        text = str(payload.get(name) or "").strip()
        if text:
            return text[:300]
    return "Hunter 查询失败"


def _check_code(payload: dict[str, Any]) -> None:
    try:
        code = int(payload.get("code"))
    except (TypeError, ValueError):
        return
    if code == 200:
        return
    detail = _error_message(payload)
    if code == 40204:
        raise HunterQuotaError(
            "Hunter 权益积分不足，已回退免费额度：免费积分按日发放且本次请求未带时间范围；"
            "请确认当日免费积分未用完，或等待次日重置"
        )
    if code in {401, 403}:
        raise HunterError(
            f"Hunter 鉴权失败（{code}）：请检查 API Key，且请求必须走国内出口代理：{detail}"
        )
    if code == 429:
        raise HunterError(f"Hunter 接口限流（429）：{detail}；请保持 8 秒以上请求间隔")
    raise HunterError(f"Hunter 查询失败（{code}）：{detail}")


async def hunter_search(
    client: httpx.AsyncClient,
    *,
    key: str,
    syntax: str,
    page: int = 1,
    page_size: int = HUNTER_DEFAULT_PAGE_SIZE,
) -> dict[str, Any]:
    key = str(key or "").strip()
    if not key:
        raise HunterError("未配置 Hunter API Key")
    page = max(1, int(page))
    page_size = min(HUNTER_MAX_PAGE_SIZE, max(1, int(page_size)))
    # Build the query string manually: Hunter requires URL-safe base64 whose
    # value is then URL encoded, and httpx would otherwise encode it twice.
    url = (
        f"{HUNTER_SEARCH_URL}?api-key={quote(key, safe='')}"
        f"&search={encode_hunter_query(syntax)}"
        f"&page={page}&page_size={page_size}&is_web=3"
    )
    response = await client.get(url)
    if response.status_code == 403:
        raise HunterError("Hunter 拒绝访问（HTTP 403）：请检查出口 IP 是否在国内")
    if response.status_code == 429:
        raise HunterError("Hunter 接口限流（HTTP 429），请稍后再试")
    if response.status_code >= 400:
        raise HunterError(f"Hunter 接口返回 HTTP {response.status_code}")
    try:
        payload = response.json()
    except ValueError as exc:
        raise HunterError("Hunter 返回格式异常") from exc
    if not isinstance(payload, dict):
        raise HunterError("Hunter 返回格式异常")
    _check_code(payload)
    data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
    records = data.get("arr") if isinstance(data, dict) else None
    if not isinstance(records, list):
        records = payload.get("arr") if isinstance(payload.get("arr"), list) else []
    try:
        total = int(data.get("total") or payload.get("total") or 0)
    except (TypeError, ValueError):
        total = 0
    return {"total": total, "arr": records, "raw": payload}


async def hunter_balance(client: httpx.AsyncClient, *, key: str) -> dict[str, Any]:
    key = str(key or "").strip()
    if not key:
        raise HunterError("未配置 Hunter API Key")
    response = await client.get(
        f"{HUNTER_USER_INFO_URL}?api-key={quote(key, safe='')}"
    )
    if response.status_code == 403:
        raise HunterError("Hunter 拒绝访问（HTTP 403）：请检查出口 IP 是否在国内")
    if response.status_code >= 400:
        raise HunterError(f"Hunter 接口返回 HTTP {response.status_code}")
    try:
        payload = response.json()
    except ValueError as exc:
        raise HunterError("Hunter 返回格式异常") from exc
    if not isinstance(payload, dict):
        raise HunterError("Hunter 返回格式异常")
    _check_code(payload)
    data = payload.get("data") if isinstance(payload.get("data"), dict) else payload

    def points(name: str) -> int | None:
        value = data.get(name) if isinstance(data, dict) else None
        try:
            return int(value)
        except (TypeError, ValueError):
            return None

    return {
        "rest_free_point": points("rest_free_point"),
        "day_free_point": points("day_free_point"),
        "rest_equity_point": points("rest_equity_point"),
    }


def _scheme_from_record(record: dict[str, Any]) -> str:
    protocol = str(record.get("protocol") or "").strip().lower()
    base_protocol = str(record.get("base_protocol") or "").strip().lower()
    banner = str(record.get("banner") or "").lower()
    for value in (base_protocol, protocol, banner):
        if "socks5" in value:
            return "socks5"
    for value in (base_protocol, protocol, banner):
        if value.startswith("http") or "http" in value:
            return "http"
    return ""


def hunter_proxies(records: list[Any]) -> list[dict[str, str]]:
    """Convert Hunter records to deduplicated ``scheme`` / ``url`` rows."""
    values: dict[str, dict[str, str]] = {}
    for record in records:
        if not isinstance(record, dict):
            continue
        host = str(record.get("ip") or "").strip()
        try:
            address = ipaddress.ip_address(host)
            port = int(record.get("port"))
        except (ValueError, TypeError):
            continue
        if not 1 <= port <= 65535:
            continue
        scheme = _scheme_from_record(record)
        if not scheme:
            continue
        host_text = f"[{address}]" if address.version == 6 else str(address)
        url = f"{scheme}://{host_text}:{port}"
        values.setdefault(url, {"scheme": scheme, "url": url})
    return list(values.values())
