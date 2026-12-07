"""Local UDS management UI/CLI parity; all external browser traffic blocked."""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path
from urllib.request import ProxyHandler, Request, build_opener

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
BASE = "http://127.0.0.1:18871"
PUBLIC = "http://127.0.0.1:18872"


def api(path, data=None):
    request = Request(BASE + path, data=json.dumps(data).encode() if data is not None else None,
                      headers={"Content-Type": "application/json"})
    with build_opener(ProxyHandler({})).open(request, timeout=30) as response:
        return json.load(response)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--chromium", default="/opt/google/chrome/chrome")
    parser.add_argument("--output", type=Path, default=Path("/tmp/proxy-inventory-secure-render"))
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    expect.set_options(timeout=30000)
    api("/fixture/reset", {"seed": True})
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=args.chromium, headless=True, args=["--no-sandbox"])
        context = browser.new_context(viewport={"width": 1440, "height": 1100})
        context.set_default_timeout(60000)
        page = context.new_page()
        errors, external, requests = [], [], []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("request", lambda request: requests.append((request.method, request.url, request.post_data)))
        def guard(route):
            if route.request.url.startswith((BASE + "/", PUBLIC + "/")):
                route.continue_()
            else:
                external.append(route.request.url); route.abort()
        context.route("**/*", guard)

        page.goto(PUBLIC + "/#proxies")
        expect(page.get_by_role("button", name="新增服务端清单节点", exact=True)).to_be_disabled()
        expect(page.get_by_text("清单同步默认关闭 / 仅限本地管理通道", exact=True)).to_be_visible()
        denied = page.request.post(PUBLIC + "/api/v1/proxy-pool/sync", data={"mode": "add"})
        assert denied.status == 403
        state = api("/fixture/state")
        assert state["reads"] == state["writes"] == 0 and not state["probed"]
        page.screenshot(path=str(args.output / "public-disabled.png"), full_page=True)

        page.goto(BASE + "/#proxies")
        expect(page.get_by_role("button", name="新增服务端清单节点", exact=True)).to_be_enabled()
        expect(page.get_by_text("服务端授权清单 · 1 个节点", exact=True)).to_be_visible()
        page.get_by_role("button", name="刷新列表", exact=True).click()
        assert not any(method == "POST" for method, _, _ in requests)
        page.screenshot(path=str(args.output / "pool.png"), full_page=True)

        def submit(mode):
            label = "新增服务端清单节点" if mode == "add" else "复查服务端清单已有节点"
            page.get_by_role("button", name=label, exact=True).click()
            drawer = page.get_by_role("dialog", name=label)
            assert drawer.get_by_role("textbox").count() == 0
            assert drawer.locator('input[type="file"]').count() == 0
            with page.expect_response(lambda response: response.url.endswith("/proxy-pool/sync") and response.request.method == "POST") as response:
                drawer.get_by_role("button", name=label, exact=True).click()
            result = response.value.json()
            expect(drawer.get_by_role("status")).to_be_visible()
            page.screenshot(path=str(args.output / (mode + ".png")), full_page=True)
            drawer.get_by_role("button", name="关闭", exact=True).click()
            expect(drawer).not_to_be_visible()
            return result

        first = submit("add")
        assert (first["added"], first["duplicate"]) == (1, 1)
        state = api("/fixture/state")
        assert state["probed"] == ["http://192.0.2.11:8080"]
        assert set(state["nodes"]) == {"http://192.0.2.11:8080", "http://192.0.2.99:8080"}
        assert submit("add")["checked"] == 0
        assert submit("recheck")["skipped"] == 1
        before = api("/fixture/state")
        rejected = page.request.post(BASE + "/api/v1/proxy-pool/sync", data={"mode": "add", "nodes": [{"proxy_url": "http://192.0.2.77:8080"}]})
        assert rejected.status == 422
        assert api("/fixture/state") == before

        api("/fixture/reset", {"seed": True, "nodes": []})
        assert submit("add")["run_id"] is None
        empty = api("/fixture/state")
        assert empty["reads"] == empty["writes"] == 0 and not empty["probed"]
        bad = {"proxy_url": "http://192.0.2.12:9999", "sources": ["owned-fixture"],
               "authorization": {"basis": "owned", "reference": "local ops fixture"}}
        api("/fixture/reset", {"seed": True, "nodes": [bad]})
        failed = submit("add")
        assert failed["status"] == "partial" and failed["failed"] == 1

        api("/fixture/reset", {"seed": True})
        state = api("/fixture/state")
        cli = subprocess.run([sys.executable, str(ROOT / "scripts/sync_proxy_inventory.py"), "--mode", "add",
                              "--socket", state["socket"]], capture_output=True, text=True, check=True)
        command = json.loads(cli.stdout)
        assert {k: v for k, v in command.items() if k != "run_id"} == {k: v for k, v in first.items() if k != "run_id"}
        assert all(json.loads(body) in ({"mode": "add"}, {"mode": "recheck"})
                   for method, url, body in requests if method == "POST" and url.endswith("/proxy-pool/sync"))
        page.get_by_role("button", name="来源与调度设置").click()
        settings = page.get_by_role("dialog", name="代理池设置")
        expect(settings.get_by_text("Hunter 精准代理", exact=True)).to_be_visible()
        assert not any("hunter/balance" in url or "queries/" in url or "refresh-all" in url for _, url, _ in requests)
        page.screenshot(path=str(args.output / "settings.png"), full_page=True)
        settings.get_by_role("button", name="关闭", exact=True).click()
        expect(settings).not_to_be_visible()
        page.set_viewport_size({"width": 390, "height": 844})
        page.screenshot(path=str(args.output / "mobile.png"), full_page=True)
        assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
        for route, title in [("proxy-settings", "代理节点"), ("proxy-settings?section=hunter", "Hunter 既有规则"),
                             ("proxies?section=policy", "调度与探活策略")]:
            page.goto(BASE + "/#" + route)
            expect(page.get_by_role("heading", name=title, exact=True)).to_be_visible()
        assert not errors, errors
        assert not external, external
        browser.close()
    print(json.dumps({"render": "passed", "uds_ui_cli_parity": "passed", "unauthorized": "denied",
        "outside_inventory": "denied", "empty_no_io": "passed", "external_requests": 0,
        "screenshots": str(args.output)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
