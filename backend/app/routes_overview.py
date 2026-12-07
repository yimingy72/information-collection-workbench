"""Read-only dashboard and observed pipeline telemetry, with no upstream I/O."""
from datetime import datetime, timezone
from uuid import UUID

from fastapi import APIRouter
from fastapi.responses import JSONResponse

from app.models import OverviewResponse, PipelineProgress, PipelineStage
from app.scan_telemetry import TERMINAL, incomplete_warnings

overview_router = APIRouter(prefix="/api/v1")
LABELS = {
    "discovery": ("企业发现", "company"), "investment": ("企业股权穿透", "page"),
    "icp": ("ICP备案", "company"), "subdomain_sources": ("根域来源收集", "root"),
    "dns": ("DNS 验证", "host"), "http": ("站点探测", "host"), "persist": ("结果落库", "row"),
}


def _repo():
    from app.main import current_repo
    return current_repo()


def elapsed_ms(start, end):
    return max(0, int((end - start).total_seconds() * 1000)) if start else 0


def build_progress(run, kind, work, counts, pool, now=None):
    now = now or datetime.now(timezone.utc)
    terminal = run["status"] in TERMINAL
    end = run.get("finished_at") or now
    elapsed = elapsed_ms(run.get("started_at"), end)
    sealed = terminal or any(row["stage"] == "_producer" and row["succeeded"] for row in work)
    stages = []

    def stage(stage_id, values, *, total=None, known=False):
        label, unit = LABELS[stage_id]
        values = dict(values)
        started = values.pop("started_at", None)
        updated = values.pop("updated_at", None)
        values.pop("stage", None)
        # No fabricated whole-run duration for an uninstrumented stage.
        duration = elapsed_ms(started, updated if terminal and updated else end) if started else 0
        state = ("incomplete" if values.get("failed") or values.get("queued") or values.get("inflight") else "complete") if terminal else (
            "running" if values.get("discovered") else "pending"
        )
        if not terminal and pool.get("global_cooldown_until") and stage_id == "icp":
            state = "cooling"
        stages.append(PipelineStage(
            id=stage_id, label=label, unit=unit, status=state, total=total,
            total_known=known, elapsed_ms=duration,
            wait_reason="shared_cooldown" if state == "cooling" else None,
            retry_at=pool.get("global_cooldown_until") if state == "cooling" else None,
            **values,
        ))

    observed = {row["stage"]: row for row in work}
    if kind == "collection":
        discovery = observed.get("discovery", {})
        total_providers = len(run.get("providers") or [run.get("provider", "tianyancha")])
        stage("discovery", discovery, total=total_providers, known=True)
        investment = observed.get("investment", {})
        known = bool(investment) and sealed and not investment.get("failed") and not discovery.get("failed") and not observed.get("_coverage", {}).get("failed")
        stage("investment", investment, total=investment.get("discovered", 0) if known else None, known=known)
        total = counts.get("total", 0)
        complete = counts.get("complete", 0) + counts.get("zero", 0)
        stage("icp", dict(discovered=total, completed=complete + counts.get("failed", 0),
                          started_at=observed.get("_icp_span", {}).get("started_at"),
                          updated_at=observed.get("_icp_span", {}).get("updated_at"),
                          succeeded=counts.get("complete", 0), zero=counts.get("zero", 0),
                          failed=counts.get("failed", 0), queued=counts.get("queued", counts.get("pending", 0)),
                          inflight=counts.get("inflight", 0), rate_per_sec=counts.get("recent_completed", 0) / 30),
              total=total if sealed else None, known=sealed)
        persisted = counts.get("persisted", 0)
    else:
        roots = len(run.get("domains") or [])
        stage("subdomain_sources", dict(discovered=roots, completed=run.get("progress", 0),
                                        succeeded=run.get("progress", 0)), total=roots, known=True)
        persisted = counts.get("persisted", 0)
        known = terminal and run["status"] == "succeeded"
        stage("dns", dict(discovered=persisted, completed=persisted, succeeded=persisted),
              total=persisted if known else None, known=known)
        if (run.get("options") or {}).get("http_probe", True):
            http_known = known and counts.get("http_completed", 0) == persisted
            stage("http", dict(discovered=persisted, completed=counts.get("http_completed", 0),
                               succeeded=counts.get("http_succeeded", 0)),
                  total=persisted if http_known else None, known=http_known)
    stage("persist", dict(discovered=persisted, completed=persisted, succeeded=persisted),
          total=persisted if terminal else None, known=terminal)
    pending = sum(item.queued + item.inflight for item in stages)
    incomplete = sum(item.failed for item in stages)
    incomplete += observed.get("_coverage", {}).get("failed", 0)
    incomplete += counts.get("unknown", 0)
    if kind == "subdomain":
        incomplete += incomplete_warnings(run.get("warnings") or [])
    if terminal and run["status"] != "succeeded":
        incomplete = max(1, incomplete)
    return PipelineProgress(
        run_id=run["id"], run_kind=kind, status=run["status"], observed_at=now,
        elapsed_ms=elapsed, producer_sealed=sealed, stages=stages,
        completeness=dict(complete=terminal and run["status"] == "succeeded" and not pending and not incomplete,
                          pending_items=pending, incomplete_items=incomplete),
        pool=dict(routable=pool["routable"], healthy=pool["ready"], cooling=pool["cooling"],
                  dead=pool["dead"], active_lanes=pool["active_lanes"]),
    )


def api_error(status, code, message, field=None, retryable=False):
    return JSONResponse(status_code=status, content={"detail": message, "error": {
        "code": code, "message": message, "field": field, "retryable": retryable, "retry_after_ms": None,
    }})


async def _progress(run_id, kind):
    try:
        identifier = UUID(run_id)
    except ValueError:
        return api_error(422, "INVALID_RUN_ID", "任务标识无效", "run_id")
    try:
        data = await _repo().scan_progress_data(identifier, kind)
    except Exception:
        return api_error(503, "TELEMETRY_UNAVAILABLE", "阶段进度暂不可用，请稍后重试", retryable=True)
    if data is None:
        return api_error(404, "RUN_NOT_FOUND", "查询记录不存在")
    return build_progress(data[0], kind, *data[1:])


@overview_router.get("/collection-runs/{run_id}/progress", response_model=PipelineProgress)
async def collection_progress(run_id: str):
    return await _progress(run_id, "collection")


@overview_router.get("/subdomain-runs/{run_id}/progress", response_model=PipelineProgress)
async def subdomain_progress(run_id: str):
    return await _progress(run_id, "subdomain")


@overview_router.get("/overview", response_model=OverviewResponse)
async def overview():
    try:
        counts, rows, pool = await _repo().scan_overview_data()
    except Exception:
        return api_error(503, "TELEMETRY_UNAVAILABLE", "总览暂不可用，请稍后重试", retryable=True)
    now = datetime.now(timezone.utc)
    active, recent = [], []
    for row in rows:
        if row["status"] in {"running", "queued"}:
            # Counts are snapshots, not a guessed completion percentage.
            duration = elapsed_ms(row.get("started_at"), now)
            active.append(dict(id=row["id"], kind=row["kind"], title=row["title"], status=row["status"],
                               phase=row.get("phase") or row["status"], progress=row["progress"],
                               total=None, elapsed_ms=duration,
                               rate_per_min=row["progress"] * 60000 / duration if duration else 0,
                               started_at=row["started_at"]))
        else:
            recent.append({**row, "summary": {}})
    return OverviewResponse(server_time=now, runs=counts, proxies=pool, active_runs=active, recent_runs=recent)
