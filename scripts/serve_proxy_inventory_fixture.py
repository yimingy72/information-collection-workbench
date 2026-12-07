"""Serve the built UI with an in-memory fixture, without a DB or upstream I/O.

Run only on loopback: .venv/bin/python scripts/serve_proxy_inventory_fixture.py
"""
from __future__ import annotations

import asyncio
import json
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "backend"), str(ROOT / "backend/tests")]

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response
from fastapi.staticfiles import StaticFiles

from app import main
from app import proxy_inventory
from app.proxy_inventory import parse_inventory, sync_inventory
from app.proxy_inventory_access import UnixAdminApp
from app.proxy_inventory_admin import management_socket
from app.proxy_sources import service
from app.routes_proxy_sources import router
from app.settings import settings as runtime_settings
from proxy_inventory_fixture import InventoryRepo, inventory_node

repo = InventoryRepo()
main.repo = repo
service.probe_candidates = repo.probe_candidates
# Explicit local fixture simulation of a read-only bind mount; this script is
# not copied into the production image. No production bypass flag is added.
private = Path(tempfile.mkdtemp(prefix="proxy-inventory-secure-fixture-"))
inventory_file = private / "authorized.json"
socket_file = private / "admin.sock"
runtime_settings.proxy_inventory_file = str(inventory_file)
proxy_inventory.readonly_mount = lambda fd: True


def install_inventory(nodes):
    if inventory_file.exists():
        inventory_file.chmod(0o600)
    inventory_file.write_text(json.dumps({"nodes": nodes}))
    inventory_file.chmod(0o400)


install_inventory([inventory_node(), inventory_node()])
app = FastAPI()
app.include_router(router)


@app.post("/fixture/reset")
async def reset(request: Request):
    data = await request.json()
    repo.nodes.clear()
    repo.probed.clear()
    repo.runs.clear()
    repo.cooling.clear()
    repo.broken = False
    if data.get("seed"):
        await sync_inventory(repo, "add", parse_inventory({"nodes": [inventory_node("http://192.0.2.99:8080", ["legacy-source"])]}))
        repo.probed.clear()
        repo.runs.append({"id": uuid4(), "source_ids": ["hunter"], "phase": "done", "status": "failed",
                          "started_at": datetime.now(timezone.utc), "stats": {"errors": 1, "fetched": 0}})
    install_inventory(data.get("nodes", [inventory_node(), inventory_node()]))
    repo.broken = data.get("broken", False)
    repo.reads = repo.writes = 0
    return {"reset": True}


@app.get("/fixture/state")
async def state():
    return {"probed": repo.probed, "nodes": list(repo.nodes), "sources": {k: v["sources"] for k, v in repo.nodes.items()},
            "reads": repo.reads, "writes": repo.writes, "socket": str(socket_file)}


@app.get("/api/v1/overview")
async def overview():
    return {"schema_version": 1, "runs": {"running": 0, "queued": 0}, "active_runs": [],
            "proxies": {"total": len(repo.nodes), "ready": len(repo.nodes), "active": len(repo.nodes),
                        "cn_ready": 0, "global_ready": len(repo.nodes), "cooling": 0, "disabled": 0, "dead": 0,
                        "probing": 0, "routable": len(repo.nodes)}}


@app.get("/api/v1/settings")
async def settings():
    return {"manual_proxies": [], "proxy_pool": "manual", "providers": [], "subdomain_api": {"has_hunter_key": False}}


@app.get("/api/v1/proxy-pool")
async def nodes():
    from app.main import _proxy_pool_node_view
    return {"items": [_proxy_pool_node_view(dict(row)) for row in repo.nodes.values()], "total": len(repo.nodes),
            "counts": {"active": len(repo.nodes)}, "filtered_counts": {"active": len(repo.nodes)}}


@app.get("/api/v1/proxy-pool/settings")
async def pool_settings():
    return main._proxy_pool_settings_view(await repo.get_proxy_pool_settings())


@app.get("/api/v1/proxy-pool/queries")
async def queries():
    return {"items": [], "total": 0}


@app.api_route("/api/{path:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE"])
async def unsupported(path: str):
    return JSONResponse(status_code=501, content={"detail": "Local fixture: unsupported operation; no upstream I/O"})


app.mount("/", StaticFiles(directory=ROOT / "frontend/dist", html=True), name="fixture-ui")


async def serve():
    import httpx
    import uvicorn
    gateway = FastAPI()
    @gateway.api_route("/{path:path}", methods=["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"])
    async def forward(request: Request, path: str):
        # Loopback-only fixture of an SSH stream forward. Authentication at
        # the destination is still the real kernel UDS, not a forwarded header.
        async with httpx.AsyncClient(transport=httpx.AsyncHTTPTransport(uds=str(socket_file)), trust_env=False) as client:
            response = await client.request(request.method, "http://127.0.0.1/" + path,
                params=request.query_params, headers=dict(request.headers), content=await request.body())
            return Response(response.content, response.status_code, headers={k: v for k, v in response.headers.items()
                if k.lower() not in {"content-length", "transfer-encoding", "connection", "content-encoding"}})
    sock = management_socket(socket_file)
    admin = uvicorn.Server(uvicorn.Config(UnixAdminApp(app), lifespan="off", proxy_headers=False, log_level="warning"))
    web = uvicorn.Server(uvicorn.Config(gateway, host="127.0.0.1", port=18871, log_level="warning"))
    public = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=18872, log_level="warning", lifespan="off"))
    try:
        await asyncio.gather(admin.serve(sockets=[sock]), web.serve(), public.serve())
    finally:
        sock.close()
        socket_file.unlink(missing_ok=True)


if __name__ == "__main__":
    asyncio.run(serve())
