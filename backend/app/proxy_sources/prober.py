"""Bounded generic probes; deliberately independent of SharedIcpLimiter."""
from __future__ import annotations

import asyncio
import base64
import ipaddress
import logging
import re
from collections import defaultdict
from dataclasses import dataclass, field
from typing import Awaitable, Callable, Iterable
from urllib.parse import urlsplit, unquote

import httpx
from python_socks.async_.asyncio import Proxy

from app.proxy_pool import proxy_http_transport, proxy_tls_context, redact_proxy_url
from app.providers.tianyancha import SEARCH_URL
from app.proxy_sources.base import Candidate
from app.settings import settings

S1_TARGET = ("1.1.1.1", 443)  # numeric IPv4, including for SOCKS4 (not SOCKS4a)
GENERIC_TARGETS = ("https://www.cloudflare.com/cdn-cgi/trace", "https://example.com/")
S1_TIMEOUT = 2.0
S2_TIMEOUT = 5.0
TYC_PROBE_URL = "https://capi.tianyancha.com" + SEARCH_URL
log = logging.getLogger(__name__)


async def verify_tianyancha(route: str) -> bool:
    """One bounded regional admission request, never a company tree crawl."""
    if route.startswith("socks4:"):
        return False
    reason = "响应不是 state=ok 的成功 JSON"
    try:
        async with asyncio.timeout(5), httpx.AsyncClient(
            transport=proxy_http_transport(route), timeout=5,
            trust_env=False, follow_redirects=False,
        ) as client:
            response = await client.post(TYC_PROBE_URL,
                headers={"Content-Type": "application/json", "Version": "TYC-Web", "User-Agent": "Mozilla/5.0"},
                json={"word": "小米", "key": "小米", "pageNum": "1", "pageSize": "1", "referer": "search", "sortType": "0"})
        if response.status_code == 419 or "bannedlocation" in response.text.casefold():
            reason = "地域受限（HTTP 419 / bannedLocation）"
        elif response.status_code != 200:
            reason = f"HTTP {response.status_code}"
        else:
            data = response.json()
            if isinstance(data, dict):
                code = str(data.get("errorCode") or "")
                if code == "301000":
                    reason = "地域受限（errorCode=301000）"
                elif code == "302004":
                    reason = "登录墙（errorCode=302004）"
                elif data.get("state") == "ok" and code in ("", "0"):
                    return True
    except (httpx.HTTPError, ValueError, OSError) as exc:
        reason = type(exc).__name__
    # Log only fixed diagnostics: upstream text may reflect credentials.
    log.warning("天眼查能力探测失败（%s）：%s", redact_proxy_url(route), reason)
    return False


@dataclass
class ProbeResult:
    candidate: Candidate
    stage1_ok: bool = False
    tls_ok: bool = False
    global_ok: bool = False
    region: str = "unknown"
    latency_ms: int | None = None
    error: str = ""
    capabilities: dict[str, bool] = field(default_factory=lambda: {
        "global_ok": False, "icp_ok": False, "tyc_ok": False})

    def row(self) -> dict:
        return {**self.candidate.row(), "stage1_ok": self.stage1_ok, "tls_ok": self.tls_ok,
                "global_ok": self.global_ok, "region": self.region, "latency_ms": self.latency_ms,
                "error": self.error, "capabilities": self.capabilities}


async def protocol_handshake(candidate: Candidate) -> None:
    """Check the actual unauthenticated proxy protocol, never just TCP/SYN."""
    # Defense in depth: callers cannot send a crafted hostname/private target
    # past the list parser by constructing a Candidate directly.
    if not candidate.proxy_url:
        address = ipaddress.ip_address(candidate.host)
        if not address.is_global or address.is_multicast or "%" in candidate.host:
            raise ValueError("候选必须为公网 IP")
    async with asyncio.timeout(S1_TIMEOUT):
        if candidate.scheme in {"socks4", "socks5"}:
            sock = await Proxy.from_url(candidate.url, rdns=False).connect(
                dest_host=S1_TARGET[0], dest_port=S1_TARGET[1], timeout=S1_TIMEOUT)
            sock.close()
            return
        if candidate.scheme not in {"http", "https"}:
            raise ValueError("不支持的代理协议")
        writer = None
        try:
            reader, writer = await asyncio.open_connection(
                candidate.host, candidate.port, limit=8192,
                ssl=proxy_tls_context() if candidate.scheme == "https" else None)
            authority = f"{S1_TARGET[0]}:{S1_TARGET[1]}"
            auth = ""
            parsed = urlsplit(candidate.url)
            if parsed.username:
                credentials = f"{unquote(parsed.username)}:{unquote(parsed.password or '')}"
                auth = "Proxy-Authorization: Basic " + base64.b64encode(credentials.encode()).decode() + "\r\n"
            writer.write(f"CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n{auth}\r\n".encode("ascii"))
            await writer.drain()
            header = await reader.readuntil(b"\r\n\r\n")
            line = header.split(b"\r\n", 1)[0]
            if len(header) > 8192 or not re.fullmatch(rb"HTTP/1\.[01] 2[0-9]{2}(?: [\x20-\x7e]*)?", line):
                raise ValueError("HTTP CONNECT 未返回合法 2xx 隧道")
            for field in header.split(b"\r\n")[1:-2]:
                name, separator, value = field.partition(b":")
                if not separator or not name.strip():
                    raise ValueError("HTTP CONNECT 响应头无效")
                # A CONNECT success switches to a tunnel; HTML bodies / chunked
                # ordinary website responses are not a successful proxy.
                if name.lower() == b"transfer-encoding" or (
                    name.lower() == b"content-length" and value.strip() != b"0"
                ):
                    raise ValueError("HTTP CONNECT 返回普通响应体而非隧道")
        finally:
            if writer is not None:
                writer.close()
                # Do not let a hostile TLS shutdown extend the 2s probe budget.


async def verified_https(candidate: Candidate) -> ProbeResult:
    result = ProbeResult(candidate, stage1_ok=True)
    started = asyncio.get_running_loop().time()
    try:
        async with httpx.AsyncClient(
            transport=proxy_http_transport(candidate.url), timeout=S2_TIMEOUT,
            trust_env=False, follow_redirects=False,
        ) as client:
            texts = []
            for url in GENERIC_TARGETS:
                async with asyncio.timeout(S2_TIMEOUT):
                    async with client.stream("GET", url) as response:
                        # A response from an HTTPS target proves the TLS session
                        # passed CA + hostname validation, even if HTTP fails.
                        result.tls_ok = True
                        if response.status_code != 200:
                            raise ValueError("通用验真目标未返回 200")
                        body = bytearray()
                        async for chunk in response.aiter_bytes():
                            body.extend(chunk)
                            if len(body) > 65536:
                                raise ValueError("通用验真响应过大")
                        texts.append(body.decode("utf-8"))
            trace = dict(line.split("=", 1) for line in texts[0].splitlines() if "=" in line)
            exit_ip = ipaddress.ip_address(trace.get("ip", ""))
            if not exit_ip.is_global or "Example Domain" not in texts[1]:
                raise ValueError("双目标内容验真失败")
            country = trace.get("loc", "")
            result.region = ("cn" if country == "CN" else "overseas") if re.fullmatch("[A-Z]{2}", country) else "unknown"
            result.global_ok = True
            result.capabilities["global_ok"] = True
            result.latency_ms = round((asyncio.get_running_loop().time() - started) * 1000)
            if result.latency_ms > settings.proxy_max_latency_ms:
                result.global_ok = result.capabilities["global_ok"] = False
                result.error = "代理延迟超过主池准入上限"
    except Exception:
        # Never persist upstream URLs, credentials or reflected response bodies.
        result.error = "可信 TLS 或双目标 HTTPS 验真失败"
    return result


async def probe_candidates(
    candidates: Iterable[Candidate], *, stage1_concurrency: int = 250,
    stage2_concurrency: int = 30,
    handshake: Callable[[Candidate], Awaitable[None]] = protocol_handshake,
    verify: Callable[[Candidate], Awaitable[ProbeResult]] = verified_https,
    on_result: Callable[[ProbeResult], Awaitable[None]] | None = None,
) -> list[ProbeResult]:
    """Finite queues and fixed workers: never create one task per dead proxy."""
    width1 = max(1, min(500, int(stage1_concurrency)))
    width2 = max(1, min(50, int(stage2_concurrency)))
    queue1: asyncio.Queue[Candidate | None] = asyncio.Queue(2000)
    queue2: asyncio.Queue[Candidate | None] = asyncio.Queue(2000)
    per_ip: dict[str, asyncio.Semaphore] = defaultdict(lambda: asyncio.Semaphore(2))
    results: list[ProbeResult] = []

    async def emit(result: ProbeResult) -> None:
        results.append(result)
        if on_result:
            await on_result(result)

    async def stage1() -> None:
        while (candidate := await queue1.get()) is not None:
            try:
                async with per_ip[candidate.host]:
                    async with asyncio.timeout(S1_TIMEOUT):
                        await handshake(candidate)
            except Exception:
                await emit(ProbeResult(candidate, error="协议握手失败或超过 2 秒"))
            else:
                await queue2.put(candidate)

    async def stage2() -> None:
        while (candidate := await queue2.get()) is not None:
            async with per_ip[candidate.host]:
                try:
                    async with asyncio.timeout(2 * S2_TIMEOUT + 1):
                        result = await verify(candidate)
                except Exception:
                    result = ProbeResult(candidate, stage1_ok=True, error="通用验真超时或失败")
            await emit(result)

    async with asyncio.TaskGroup() as group:
        workers1 = [group.create_task(stage1()) for _ in range(width1)]
        workers2 = [group.create_task(stage2()) for _ in range(width2)]
        seen = set()
        for candidate in candidates:
            if candidate.endpoint_key not in seen:
                seen.add(candidate.endpoint_key)
                await queue1.put(candidate)
        for _ in workers1:
            await queue1.put(None)
        await asyncio.gather(*workers1)
        for _ in workers2:
            await queue2.put(None)
        await asyncio.gather(*workers2)
    return results
