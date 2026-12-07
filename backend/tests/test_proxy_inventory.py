import asyncio
import json
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from pathlib import Path

import httpx
import pytest

from app import main
from app.proxy_inventory import parse_inventory, sync_inventory
from app.proxy_sources import service
from proxy_inventory_fixture import InventoryRepo, inventory_node


@pytest.fixture
def repo(monkeypatch):
    repo = InventoryRepo()
    monkeypatch.setattr(main, "repo", repo)
    monkeypatch.setattr(service, "probe_candidates", repo.probe_candidates)
    return repo


def payload(nodes=None, mode="add"):
    return {"mode": mode, "nodes": [inventory_node()] if nodes is None else nodes}


@pytest.mark.asyncio
async def test_exact_inventory_repetition_provenance_and_recheck_boundaries(repo):
    first = inventory_node("socks5h://192.0.2.11:1080", ["source-one"])
    alias = inventory_node("socks5://192.0.2.11:1080", ["source-two"])
    result = await sync_inventory(repo, payload([first, alias]))
    assert (result["added"], result["duplicate"], result["checked"]) == (1, 1, 1)
    assert repo.probed == ["socks5://192.0.2.11:1080"]
    assert repo.nodes[repo.probed[0]]["sources"] == ["manual", "source-one", "source-two"]
    outside = "http://192.0.2.99:8080"
    await sync_inventory(repo, payload([inventory_node(outside, ["hunter"])]))
    untouched = deepcopy(repo.nodes[outside])
    repeat = await sync_inventory(repo, payload([first, alias]))
    assert (repeat["added"], repeat["existing"], repeat["checked"]) == (0, 1, 0)
    key = "socks5://192.0.2.11:1080"
    repo.nodes[key]["next_probe_at"] = datetime.now(timezone.utc) - timedelta(seconds=1)
    checked = await sync_inventory(repo, payload([first, inventory_node("http://192.0.2.77:8080")], "recheck"))
    assert (checked["checked"], checked["missing"], checked["added"]) == (1, 1, 0)
    assert checked["status"] == "partial"
    assert repo.nodes[outside] == untouched
    assert "http://192.0.2.77:8080" not in repo.nodes
    assert (await sync_inventory(repo, payload([first], "recheck")))["skipped"] == 1
    assert repo.probed.count(key) == 2


@pytest.mark.asyncio
async def test_empty_inventory_never_expands_to_pool_and_failure_feedback_is_safe(repo):
    await sync_inventory(repo, payload())
    before = deepcopy(repo.nodes)
    for mode in ("add", "recheck"):
        result = await sync_inventory(repo, payload([], mode))
        assert result["checked"] == result["added"] == result["unique"] == 0
        assert "空清单" in result["message"]
    assert repo.nodes == before
    bad = inventory_node("http://192.0.2.22:9999")
    result = await sync_inventory(repo, payload([bad]))
    assert result["status"] == "partial" and result["failed"] == 1 and result["errors"]
    assert bad["proxy_url"] not in repo.nodes
    retry = await sync_inventory(repo, payload([bad]))
    assert retry["skipped"] == 1 and retry["checked"] == 0
    repo.broken = True
    failed = await sync_inventory(repo, payload())
    assert failed["status"] == "failed" and failed["errors"]
    assert "password" not in json.dumps(repo.runs, default=str)
    history = service.run_view(repo.runs[0])
    assert history["errors"] == len(failed["errors"])
    assert history["summary"]["errors"] == failed["errors"]


@pytest.mark.asyncio
async def test_missing_authorization_and_source_labels_cannot_grant_permission(repo):
    for sources in (["manual"], ["hunter"], ["owned"], ["authorized_inventory"]):
        node = inventory_node(sources=sources)
        del node["authorization"]
        with pytest.raises(ValueError, match="authorization"):
            await sync_inventory(repo, payload([node]))
    node = inventory_node()
    node["authorization"] = {"basis": "permission", "reference": " "}
    with pytest.raises(ValueError, match="授权记录"):
        parse_inventory(payload([node]))
    assert not repo.probed and not repo.runs


@pytest.mark.asyncio
async def test_entire_inventory_is_validated_before_any_probe_or_write(repo):
    bad = inventory_node("http://192.0.2.22:8080")
    bad["authorization"]["basis"] = "imported"
    with pytest.raises(ValueError, match="第 2 项"):
        await sync_inventory(repo, payload([inventory_node(), bad]))
    assert not repo.probed and not repo.nodes and not repo.runs
    expanded = inventory_node("http://[2001:4860:4860:0:0:0:0:8888]:8080")
    compact = inventory_node("http://[2001:4860:4860::8888]:8080", ["second"])
    _, nodes, duplicates = parse_inventory(payload([expanded, compact]))
    assert len(nodes) == duplicates == 1 and nodes[0]["url"] == compact["proxy_url"]


@pytest.mark.asyncio
async def test_api_validation_and_unavailable_response_do_not_reflect_credentials(repo):
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url="http://fixture", trust_env=False) as client:
        invalid = inventory_node("http://username:secret@fixture.test:broken")
        response = await client.post("/api/v1/proxy-pool/sync", json=payload([invalid]))
        assert response.status_code == 422
        assert "secret" not in response.text
        response = await client.post("/api/v1/proxy-pool/sync", content=b"{" + b"x" * 1000000)
        assert response.status_code == 413
        repo.broken = True
        response = await client.post("/api/v1/proxy-pool/sync", json=payload())
        assert response.status_code == 503 and "password" not in response.text
        assert "重试同一清单" in response.json()["detail"]


@pytest.mark.asyncio
async def test_cli_and_button_api_have_identical_results_with_local_fixture(repo, tmp_path):
    # Exercise a real CLI subprocess over loopback and the same endpoint used
    # by syncProxyInventory. The only probes are the fixture function above.
    import socket
    import sys
    import uvicorn
    from fastapi import FastAPI
    from app.routes_proxy_sources import router

    app = FastAPI()
    app.include_router(router)
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(app, log_level="error", lifespan="off"))
    task = asyncio.create_task(server.serve(sockets=[sock]))
    try:
        while not server.started:
            await asyncio.sleep(.01)
        manifest = tmp_path / "inventory.json"
        script = Path(__file__).resolve().parents[2] / "scripts/sync_proxy_inventory.py"
        for mode, nodes, failed_repo in [("add", [inventory_node(), inventory_node()], False),
                                         ("add", [], False), ("recheck", [inventory_node()], False),
                                         ("add", [inventory_node("http://192.0.2.11:9999")], False),
                                         ("add", [inventory_node()], True)]:
            repo.nodes.clear()
            repo.cooling.clear()
            repo.broken = failed_repo
            async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}", trust_env=False) as client:
                button = (await client.post("/api/v1/proxy-pool/sync", json=payload(nodes, mode))).json()
            repo.nodes.clear()
            repo.cooling.clear()
            manifest.write_text(json.dumps({"nodes": nodes}))
            proc = await asyncio.create_subprocess_exec(sys.executable, str(script), "--manifest", str(manifest),
                "--mode", mode, "--api-base", f"http://127.0.0.1:{port}",
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
            stdout, stderr = await proc.communicate()
            command = json.loads(stdout or stderr)
            assert {k: v for k, v in command.items() if k != "run_id"} == {k: v for k, v in button.items() if k != "run_id"}
            assert proc.returncode == (0 if button["status"] == "succeeded" else 1)
    finally:
        server.should_exit = True
        await task
        sock.close()
