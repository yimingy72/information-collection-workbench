from __future__ import annotations

import asyncio
import json
import logging
import re
from contextlib import AbstractAsyncContextManager
from typing import Any, Callable
from urllib.parse import quote, unquote, urlsplit, urlunsplit

import httpx

from app.icp_budget import IcpSharedRateLimited, retry_after_seconds

ICP_PROBE_URL = "https://beian.miit.gov.cn/"
logger = logging.getLogger(__name__)


class ProxyPoolError(RuntimeError):
    pass


def parse_proxy_url(value: str) -> dict[str, Any]:
    raw = str(value or "").strip()
    if any(character.isspace() for character in raw):
        raise ValueError("代理地址不能包含空白字符，请对用户名密码中的特殊字符进行 URL 编码")
    try:
        parsed = urlsplit(raw if "://" in raw else f"http://{raw}")
        scheme = parsed.scheme.lower()
        if scheme == "socks":
            scheme = "socks5"
        if scheme not in {"http", "https", "socks5", "socks5h"} or not parsed.hostname:
            raise ValueError("代理地址必须是 HTTP(S) 或 SOCKS5://[用户名:密码@]主机:端口")
        if parsed.path not in {"", "/"} or parsed.query or parsed.fragment:
            raise ValueError("代理地址不能包含路径、查询参数或片段")
        port = parsed.port
        if not port:
            raise ValueError("代理地址必须包含有效端口")
        host = parsed.hostname
        if ":" not in host:
            host = host.encode("idna").decode("ascii")
        return {
            "scheme": scheme,
            "host": host,
            "port": port,
            "username": unquote(parsed.username or ""),
            "password": unquote(parsed.password or ""),
        }
    except ValueError as exc:
        # urllib errors may contain the original credential-bearing URL.
        if str(exc).startswith("代理"):
            raise
        raise ValueError("代理地址或端口无效") from None


def manual_proxy_url(row: dict[str, Any]) -> str:
    host = str(row.get("host") or "").strip()
    port = int(row.get("port") or 0)
    if not host or not port:
        return ""
    if ":" in host:
        host = f"[{host}]"
    username = str(row.get("username") or "")
    password = str(row.get("password") or "")
    auth = f"{quote(username, safe='')}:{quote(password, safe='')}@" if username or password else ""
    return urlunsplit((str(row.get("scheme") or "http"), f"{auth}{host}:{port}", "", "", ""))


def parse_proxy_batch(content: str) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    raw = content.lstrip("\ufeff").strip()
    if raw.startswith(("[", "{")):
        try:
            data = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise ValueError(f"JSON 格式错误：第 {exc.lineno} 行，第 {exc.colno} 列") from None
        entries = data.get("proxies") if isinstance(data, dict) else data
        if not isinstance(entries, list):
            raise ValueError("JSON 需为代理数组或包含 proxies 数组的对象")
        numbered = list(enumerate(entries, 1))
    else:
        numbered = [(n, line.strip()) for n, line in enumerate(raw.splitlines(), 1)
                    if line.strip() and not line.lstrip().startswith("#")]
    if not numbered:
        raise ValueError("没有可导入的代理地址")
    if len(numbered) > 1000:
        raise ValueError("每批最多导入 1000 个代理")
    values, errors = [], []
    for line, item in numbered:
        if isinstance(item, dict):
            item = next((item[key] for key in ("proxy_url", "socks5", "http", "https", "addr")
                         if isinstance(item.get(key), str) and item[key].strip()), "")
        try:
            if not isinstance(item, str) or not item.strip():
                raise ValueError("未找到代理地址")
            values.append(parse_proxy_url(item))
        except ValueError as exc:
            errors.append({"line": line, "detail": str(exc)})
    return values, errors


def manual_proxy_urls(config: dict[str, Any]) -> list[str]:
    return list(dict.fromkeys(
        url for row in config.get("manual_proxies") or []
        if row.get("enabled") and row.get("status") == "ready"
        if (url := manual_proxy_url(row))
    ))


def managed_proxy_urls(config: dict[str, Any]) -> list[str]:
    """Active nodes from the persisted Hunter/manual proxy pool."""
    return list(dict.fromkeys(
        url for row in config.get("proxy_pool_nodes") or []
        if row.get("status", "active") == "active"
        if (url := str(row.get("url") or "").strip())
    ))


def require_proxy_urls(config: dict[str, Any]) -> list[str]:
    urls = list(dict.fromkeys([*manual_proxy_urls(config), *managed_proxy_urls(config)]))
    if not urls:
        raise ProxyPoolError("没有可用代理，请在基础配置中添加并检测 HTTP / SOCKS5 代理")
    return urls


def redact_proxy_url(url: str) -> str:
    """Hide credentials while keeping the host/port visible in API responses."""
    raw = str(url or "").strip()
    if not raw:
        return ""
    try:
        parsed = urlsplit(raw)
    except ValueError:
        return "****"
    host = parsed.hostname or ""
    if ":" in host:
        host = f"[{host}]"
    auth = "****@" if parsed.username or parsed.password else ""
    if not host:
        return "****"
    port = f":{parsed.port}" if parsed.port else ""
    return f"{parsed.scheme}://{auth}{host}{port}"


def redact_proxy_error(exc: Exception) -> str:
    text = " ".join(str(exc).split())
    text = re.sub(r"(?i)((?:https?|socks5h?)://)[^\s/]*@", r"\1****@", text)
    text = re.sub(r"(https?://[^\s?'\"<>]+)\?[^\s'\"<>]*", r"\1?****", text)
    return text[:500] or type(exc).__name__


async def _tcp_reachable(host: str, port: int, timeout: float) -> None:
    """Prove the proxy listener accepts a TCP connection within ``timeout``."""
    writer = None
    try:
        async with asyncio.timeout(timeout):
            _reader, writer = await asyncio.open_connection(host, port)
    except (OSError, TimeoutError) as exc:
        raise ProxyPoolError("TCP 连接失败或超时") from exc
    finally:
        if writer is not None:
            writer.close()
            try:
                async with asyncio.timeout(1):
                    await writer.wait_closed()
            except (OSError, TimeoutError):
                pass


async def _fetch_homepage(proxy: str, http_timeout: float) -> httpx.Response:
    """One budgeted HTTP layer of the liveness probe."""
    label = redact_proxy_url(proxy)
    try:
        async with asyncio.timeout(http_timeout):
            async with httpx.AsyncClient(
                proxy=proxy,
                timeout=httpx.Timeout(http_timeout),
                trust_env=False,
                follow_redirects=False,
            ) as client:
                return await client.get(ICP_PROBE_URL)
    except httpx.TimeoutException as exc:
        raise ProxyPoolError(f"代理 {label} 访问工信部超时（{http_timeout:g} 秒）") from exc
    except TimeoutError as exc:
        raise ProxyPoolError(f"代理 {label} 访问工信部硬超时（{http_timeout:g} 秒）") from exc
    except (httpx.HTTPError, OSError) as exc:
        raise ProxyPoolError(
            f"代理 {label} 访问工信部失败：{redact_proxy_error(exc)}"
        ) from exc


async def _probe_egress_once(
    proxy: str,
    parsed: dict[str, Any],
    *,
    connect_timeout: float,
    http_timeout: float,
    http_guard: Callable[[], AbstractAsyncContextManager[None]] | None,
) -> None:
    label = redact_proxy_url(proxy)
    try:
        await _tcp_reachable(parsed["host"], int(parsed["port"]), connect_timeout)
    except ProxyPoolError as exc:
        raise ProxyPoolError(f"代理 {label} {exc}") from None

    # The shared page budget must wrap the HTTP request itself, not the TCP
    # check, and every retry gets its own budget slot instead of bypassing it.
    if http_guard is None:
        response = await _fetch_homepage(proxy, http_timeout)
    else:
        async with http_guard():
            response = await _fetch_homepage(proxy, http_timeout)
    if response.status_code == 429:
        raise IcpSharedRateLimited(
            retry_after_seconds(response.headers.get("Retry-After", "8")), upstream=True
        )
    if response.status_code not in (200, 521):
        raise ProxyPoolError(f"代理 {label} 访问工信部返回 HTTP {response.status_code}")


async def probe_egress(
    proxy: str,
    *,
    connect_timeout: float = 3.0,
    http_timeout: float = 8.0,
    attempts: int = 2,
    http_guard: Callable[[], AbstractAsyncContextManager[None]] | None = None,
) -> None:
    """Cheap lane probe before a proxy is handed a full ICP page session.

    A hung exit accepts TCP but never answers MIIT, so a connect-only check
    would still burn the 90s page timeout. Probe both layers: TCP first, then
    one homepage request. 200 and 521 are both healthy (521 is the JS-cookie
    challenge). 429 is reported as shared rate limiting instead of a dead
    exit so a rate-limited but working proxy is not quarantined.

    Public proxies blip constantly, so a failed probe is retried once
    immediately (``attempts=2``); only two consecutive failures count as this
    probe failing. ``http_guard`` lets the caller put each HTTP attempt under
    its shared page budget, so retries are never unaccounted requests.
    """
    parsed = parse_proxy_url(proxy)
    connect_timeout = max(0.5, min(float(connect_timeout), 15.0))
    http_timeout = max(0.5, min(float(http_timeout), 60.0))
    attempt_count = max(1, min(int(attempts), 3))
    last_error: ProxyPoolError | None = None
    for attempt in range(attempt_count):
        try:
            await _probe_egress_once(
                proxy,
                parsed,
                connect_timeout=connect_timeout,
                http_timeout=http_timeout,
                http_guard=http_guard,
            )
            return
        except ProxyPoolError as exc:
            last_error = exc
            if attempt + 1 < attempt_count:
                logger.info("icp_egress_probe_retry=%s", json.dumps({
                    "route": redact_proxy_url(proxy),
                    "attempt": attempt + 1,
                    "reason": redact_proxy_error(exc),
                }, ensure_ascii=False))
    if last_error is not None:
        raise last_error


async def probe_icp_proxy(proxy: str) -> int:
    started = asyncio.get_running_loop().time()
    async with asyncio.timeout(10):
        async with httpx.AsyncClient(proxy=proxy, timeout=8, trust_env=False, follow_redirects=False) as client:
            response = await client.get(ICP_PROBE_URL)
    if response.status_code == 429:
        raise IcpSharedRateLimited(retry_after_seconds(response.headers.get("Retry-After", "8")), upstream=True)
    # The official homepage normally returns this JS cookie challenge first.
    challenge = response.status_code == 521 and "document.cookie" in response.text
    if response.status_code >= 400 and not challenge:
        raise ProxyPoolError(f"工信部接口返回 HTTP {response.status_code}")
    return max(0, round((asyncio.get_running_loop().time() - started) * 1000))


class ProxyPoolTransport(httpx.AsyncBaseTransport):
    """Round-robin persistent proxy connections; retry only connection failures."""

    def __init__(self, routes: list[str]) -> None:
        if not routes:
            raise ProxyPoolError("代理池没有可用入口")
        limits = httpx.Limits(max_connections=8, max_keepalive_connections=8, keepalive_expiry=60)
        self.transports = [
            httpx.AsyncHTTPTransport(proxy=route, trust_env=False, limits=limits)
            for route in dict.fromkeys(routes)
        ]
        self.cooldown_until = [0.0] * len(self.transports)
        self.cursor = 0

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        loop = asyncio.get_running_loop()
        start = self.cursor
        self.cursor = (start + 1) % len(self.transports)
        for offset in range(len(self.transports)):
            index = (start + offset) % len(self.transports)
            if self.cooldown_until[index] > loop.time():
                continue
            try:
                return await self.transports[index].handle_async_request(request)
            except (httpx.ConnectError, httpx.ConnectTimeout, httpx.ProxyError):
                self.cooldown_until[index] = loop.time() + 15
        raise httpx.ProxyError("代理池入口均连接失败或暂时冷却，请检查代理状态", request=request)

    async def aclose(self) -> None:
        await asyncio.gather(*(transport.aclose() for transport in self.transports))
