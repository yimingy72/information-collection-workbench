from __future__ import annotations

from typing import Any

import httpx

from app.proxy_pool import ProxyPoolTransport


def merge_cookie(*parts: str) -> str:
    values: list[str] = []
    for part in parts:
        text = " ".join(str(part or "").replace("\n", " ").split()).strip().strip(";")
        if text:
            values.append(text)
    return "; ".join(values)


def make_client(
    *,
    headers: dict[str, str],
    timeout: float,
    cookie: str = "",
    base_url: str | None = None,
    follow_redirects: bool = True,
    proxy: str | list[str] = "",
) -> httpx.AsyncClient:
    request_headers = dict(headers)
    merged = merge_cookie(cookie)
    if merged:
        request_headers["Cookie"] = merged
    kwargs: dict[str, Any] = {
        "timeout": timeout,
        "headers": request_headers,
        "follow_redirects": follow_redirects,
        "trust_env": False,
    }
    if base_url:
        kwargs["base_url"] = base_url
    if isinstance(proxy, list):
        kwargs["transport"] = ProxyPoolTransport(proxy)
    elif proxy:
        kwargs["proxy"] = proxy
    return httpx.AsyncClient(**kwargs)
