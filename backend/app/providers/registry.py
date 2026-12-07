from __future__ import annotations

from typing import Any

from app.providers.names import normalize_providers
from app.providers.tianyancha import AnonymousTianyancha
from app.proxy_pool import require_proxy_urls
from app.settings import settings


def build_providers(
    provider_ids: list[str] | None,
    config: dict[str, Any] | None = None,
) -> list:
    runtime = config or {}
    routes = require_proxy_urls(runtime, capability="tyc_ok")
    providers = []
    for provider_id in normalize_providers(provider_ids):
        if provider_id == "tianyancha":
            providers.append(AnonymousTianyancha(
                settings.tianyancha_base_url,
                proxy=routes,
            ))
    return providers
