"""Local Chromium UI/CLI parity check. Requires playwright in the test venv.

Start serve_proxy_inventory_fixture.py first; this script refuses external traffic.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.request import ProxyHandler, Request, build_opener

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
BASE = "http://127.0.0.1:18871"
NODE = {"proxy_url": "http://192.0.2.11:8080", "sources": ["fixture-ui"],
        "authorization": {"basis": "owned", "reference": "local UI fixture"}}


def api(path, data=None):
    request = Request(BASE + path, data=json.dumps(data).encode() if data is not None else None,
                      headers={"Content-Type": "application/json"})
    with build_opener(ProxyHandler({})).open(request, timeout=30) as response:
        return json.load(response)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--chromium", default="/opt/google/chrome/chrome")
    parser.add_argument("--output", type=Path, default=Path("/tmp/proxy-inventory-render"))
    args = parser.parse_args()
    expect.set_options(timeout=30000)
    args.output.mkdir(parents=True, exist_ok=True)
    api("/fixture/reset", {"seed": True})
    with sync_playwright() as playwright, TemporaryDirectory() as temp:
        browser = playwright.chromium.launch(executable_path=args.chromium, headless=True, args=["--no-sandbox"])
        context = browser.new_context(viewport={"width": 1440, "height": 1100})
        context.set_default_timeout(60000)
        page = context.new_page()
        errors, external, mutations, requests = [], [], [], []
        page.on("pageerror", lambda error: errors.append(str(error)))
        def observed(request):
            requests.append(request.url)
            if request.method == "POST":
                mutations.append(request.url)
        page.on("request", observed)

        def guard(route):
            if route.request.url.startswith(BASE + "/"):
                route.continue_()
            else:
                external.append(route.request.url)
                route.abort()

        context.route("**/*", guard)
        page.goto(BASE + "/#proxies")
        expect(page.get_by_role("heading", name="代理节点", exact=True)).to_be_visible()
        expect(page.get_by_role("heading", name="近期更新结果")).to_be_visible()
        expect(page.get_by_role("button", name="刷新列表", exact=True)).to_be_visible()
        page.get_by_role("button", name="刷新列表", exact=True).click()
        assert not mutations, "refresh list must remain read-only"
        page.screenshot(path=str(args.output / "pool.png"), full_page=True)

        def submit(mode, nodes):
            label = "新增授权清单内节点" if mode == "add" else "复查授权清单内已有节点"
            page.get_by_role("button", name=label, exact=True).click()
            drawer = page.get_by_role("dialog", name=label)
            drawer.get_by_role("textbox", name="逐节点授权清单").fill(json.dumps({"nodes": nodes}))
            with page.expect_response(lambda response: response.url.endswith("/proxy-pool/sync") and response.request.method == "POST") as response:
                drawer.get_by_role("button", name=label, exact=True).click()
            result = response.value.json()
            expect(drawer.get_by_role("status")).to_be_visible()
            page.screenshot(path=str(args.output / (mode + ".png")), full_page=True)
            drawer.get_by_role("button", name="关闭", exact=True).click()
            expect(drawer).not_to_be_visible()
            return result

        first = submit("add", [NODE, NODE])
        assert (first["added"], first["duplicate"]) == (1, 1)
        state = api("/fixture/state")
        assert state["probed"] == [NODE["proxy_url"]]
        assert set(state["nodes"]) == {NODE["proxy_url"], "http://192.0.2.99:8080"}
        repeat = submit("add", [NODE])
        assert repeat["checked"] == repeat["added"] == 0 and repeat["existing"] == 1
        assert submit("add", [])["unique"] == 0
        check = submit("recheck", [NODE])
        assert check["skipped"] == 1 and check["added"] == 0
        failed = submit("add", [{**NODE, "proxy_url": "http://192.0.2.12:9999"}])
        assert failed["status"] == "partial" and failed["failed"] == 1
        page.get_by_role("button", name="新增授权清单内节点", exact=True).click()
        drawer = page.get_by_role("dialog", name="新增授权清单内节点")
        drawer.get_by_role("textbox", name="逐节点授权清单").fill(json.dumps({"nodes": [{"proxy_url": NODE["proxy_url"], "sources": ["manual"]}]}))
        drawer.get_by_role("button", name="新增授权清单内节点", exact=True).click()
        expect(drawer.get_by_role("alert")).to_contain_text("authorization")
        page.screenshot(path=str(args.output / "validation.png"), full_page=True)
        drawer.get_by_role("button", name="关闭", exact=True).click()
        expect(drawer).not_to_be_visible()
        api("/fixture/reset", {"seed": True})
        manifest = Path(temp) / "manifest.json"
        manifest.write_text(json.dumps({"nodes": [NODE, NODE]}))
        cli = subprocess.run([sys.executable, str(ROOT / "scripts/sync_proxy_inventory.py"), "--manifest", str(manifest),
                              "--mode", "add", "--api-base", BASE], capture_output=True, text=True, check=True)
        command = json.loads(cli.stdout)
        assert {k: v for k, v in command.items() if k != "run_id"} == {k: v for k, v in first.items() if k != "run_id"}
        page.get_by_role("button", name="来源与调度设置").click()
        settings = page.get_by_role("dialog", name="代理池设置")
        expect(settings.get_by_text("免费渠道（本地 fixture）", exact=True)).to_be_visible()
        expect(settings.get_by_text("Hunter 精准代理", exact=True)).to_be_visible()
        expect(settings.get_by_text("查询消耗共享 Hunter 额度；打开设置不查询余额", exact=True)).to_be_visible()
        assert not any("hunter/balance" in url or "queries/" in url or "refresh-all" in url for url in requests)
        page.screenshot(path=str(args.output / "settings.png"), full_page=True)
        settings.get_by_role("button", name="Close", exact=True).click()
        expect(settings).not_to_be_visible()
        page.set_viewport_size({"width": 390, "height": 844})
        page.screenshot(path=str(args.output / "mobile.png"), full_page=True)
        assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth"), "page overflows mobile viewport"
        for hash_path, title in [("proxy-settings", "代理节点"), ("proxy-settings?section=hunter", "Hunter 既有规则"),
                                 ("proxies?section=policy", "调度与探活策略")]:
            page.goto(BASE + "/#" + hash_path)
            expect(page.get_by_role("heading", name=title, exact=True)).to_be_visible()
        assert not errors, errors
        assert not external, external
        browser.close()
    print(json.dumps({"render": "passed", "ui_cli_parity": "passed", "repeated_empty_failure": "passed",
                      "deep_links": "passed", "external_requests": 0, "screenshots": str(args.output)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
