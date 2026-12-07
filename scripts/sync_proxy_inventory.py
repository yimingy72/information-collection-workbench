"""Update only explicitly owned/authorized inventory via the same API as the UI.

No discovery, Hunter requests, implicit all-pool recheck, or deletion of absent nodes.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None  # Never forward an inventory's credentials to a redirect target.


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", required=True, type=Path, help="本地 JSON：逐节点授权与来源清单")
    parser.add_argument("--mode", required=True, choices=("add", "recheck"),
                        help="add 仅新增清单内缺失节点；recheck 仅复查清单内已有持久池节点")
    parser.add_argument("--api-base", default="http://127.0.0.1:8000", help="工作台内部 API 地址")
    args = parser.parse_args(argv)
    try:
        base = urlsplit(args.api_base)
        if base.scheme not in ("http", "https") or not base.hostname or base.username or base.password or base.query or base.fragment:
            raise ValueError("API 地址无效")
        raw = args.manifest.read_bytes()
        if len(raw) > 1_000_000:
            raise ValueError("授权清单不得超过 1 MB")
        data = json.loads(raw)
        if not isinstance(data, dict) or set(data) != {"nodes"}:
            raise ValueError("清单顶层仅允许 nodes 字段")
        payload = json.dumps({"mode": args.mode, **data}).encode()
        request = Request(args.api_base.rstrip("/") + "/api/v1/proxy-pool/sync", data=payload,
                          headers={"Content-Type": "application/json"}, method="POST")
        # This is the internal application API, not business upstream traffic.
        with build_opener(ProxyHandler({}), NoRedirect()).open(request, timeout=120) as response:
            result = json.load(response)
        print(json.dumps(result, ensure_ascii=False))
        return 0 if result.get("status") == "succeeded" else 1
    except HTTPError as exc:
        # Print only the service's safe JSON, never a raw reflected HTML body.
        try:
            result = json.load(exc)
            print(json.dumps(result, ensure_ascii=False), file=sys.stderr)
        except (ValueError, UnicodeError):
            print(f"更新请求失败（HTTP {exc.code}）", file=sys.stderr)
    except (OSError, ValueError, URLError):
        print("更新失败：请检查本地 JSON 授权清单及 API 地址；未执行来源搜索", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
