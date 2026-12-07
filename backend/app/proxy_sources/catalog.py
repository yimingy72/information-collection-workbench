from __future__ import annotations

from app.proxy_sources.base import BaseProxySource, ListSource, SourceBatch


class HunterSource(BaseProxySource):
    id, kind, label = "hunter", "hunter", "Hunter 精准代理"
    protocols, tier, refresh_seconds = ("http", "socks5"), "A", 86400

    async def fetch(self, client, state) -> SourceBatch:
        # Its authenticated, budgeted adapter is executed by SourceService;
        # never accept keys or upstream request options from source settings.
        raise RuntimeError("Hunter 必须通过共享限流与预算适配器采集")


class ProxySourceRegistry:
    def __init__(self) -> None:
        self.sources: dict[str, BaseProxySource] = {}

    def register(self, source: BaseProxySource) -> None:
        if source.id in self.sources:
            raise ValueError("重复的代理来源 ID")
        self.sources[source.id] = source

    def get(self, source_id: str) -> BaseProxySource:
        return self.sources[source_id]


def default_registry() -> ProxySourceRegistry:
    registry = ProxySourceRegistry()
    raw = "https://raw.githubusercontent.com"

    def add(source_id, path, protocol="mixed", tier="B", enabled=True):
        registry.register(ListSource(source_id, source_id, ((f"{raw}/{path}", protocol),),
                                     tier=tier, enabled=enabled))

    add("maximilianfeix", "maximilianfeix/free-proxy-list/main/all.txt", tier="A")
    registry.get("maximilianfeix").label = "全网高产免费代理聚合"
    registry.register(HunterSource())
    return registry
