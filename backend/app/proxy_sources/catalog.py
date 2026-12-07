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
    registry.get("maximilianfeix").label = "MaximilianFeix 精选列表"
    for protocol in ("socks5", "socks4", "http"):
        suffix = (f"?request=displayproxies&protocol={protocol}&timeout=5000"
                  "&country=all&ssl=all&anonymity=all")
        registry.register(ListSource(
            f"proxyscrape_v4_{protocol}", f"ProxyScrape v4 {protocol}",
            ((f"https://api.proxyscrape.com/v4/free-proxy-list/get{suffix}&limit=2000", protocol),),
            tier="B" if protocol == "http" else "A",
            fallback=f"https://api.proxyscrape.com/v3/free-proxy-list/get{suffix}&proxy_format=ipport&format=text"))
        add(f"monosans_{protocol}", f"monosans/proxy-list/main/proxies/{protocol}.txt",
            protocol, "A" if protocol == "socks4" else "B")
        add(f"zloi_{protocol}", f"zloi-user/hideip.me/master/{protocol}.txt",
            protocol, "A" if protocol == "socks5" else "B")
    add("vakhov_socks5", "vakhov/fresh-proxy-list/master/socks5.txt", "socks5", "A")
    add("iplocate_mixed", "iplocate/free-proxy-list/main/all-proxies.txt")
    add("roosterkid_socks4", "Roosterkid/openproxylist/main/SOCKS4.txt", "socks4")
    registry.register(ListSource("thespeedx", "TheSpeedX 备用", tuple(
        (f"{raw}/TheSpeedX/PROXY-List/master/{p}.txt", p) for p in ("http", "socks4", "socks5")),
        tier="C", enabled=False))
    add("proxifly", "proxifly/free-proxy-list/main/proxies/all/data.txt", enabled=False, tier="C")
    registry.register(ListSource("geonode", "GeoNode 最新 500 条（备用）", ((
        "https://proxylist.geonode.com/api/proxy-list?limit=500&page=1&sort_by=lastChecked&sort_type=desc",
        "mixed"),), tier="C", enabled=False, json_format=True))
    registry.register(HunterSource())
    return registry
