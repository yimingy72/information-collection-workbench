from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import math
import re
import time
from asyncio import CancelledError
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any
from uuid import uuid4

import httpx


from app.providers.pagination import ProviderError, ProviderRateLimited, all_pages, bounded_request, reported_total
from app.icp_budget import retry_after_seconds
from app.settings import settings
from app.proxy_pool import ProxyPoolError, require_proxy_urls

logger = logging.getLogger(__name__)


def _log_investment_attempt(route, body, started, response, outcome):
    """Summarize a physical attempt, not a successfully parsed business page.

    Only fixed keys, bounded numbers/enums and hashes leave this boundary.
    Diagnostics must never replace the request's original result or exception.
    """
    try:
        def number(value):
            if type(value) is int and 0 <= value <= 999999999999999999:
                return value
            if isinstance(value, str) and re.fullmatch(r"[0-9]{1,18}", value):
                return int(value)
            return None

        event = {
            "attempt_id": uuid4().hex, "scope": investment_scope(route),
            "finished_at": round(time.time(), 6),
            "gid": number(body.get("gid")), "page": number(body.get("pageNum")),
            "elapsed_ms": round((time.monotonic() - started) * 1000, 3),
            "outcome": outcome, "response_received": response is not None,
            "response_kind": "unknown",
            "http_status": None, "error_code": None, "state": None, "special": None,
            "data_type": None, "result_rows": None, "total": None,
            "trace_hash": None, "retry_after_seconds": None,
            "request_cookie": None, "denial": None, "message_hash": None,
        }
        if response is not None:
            event["http_status"] = response.status_code
            if response.status_code >= 400:
                event["response_kind"] = "http_error"
            elif 300 <= response.status_code < 400:
                event["response_kind"] = "redirect"
            event["request_cookie"] = "cookie" in response.request.headers
            trace = response.headers.get("traceid")
            if trace:
                event["trace_hash"] = hashlib.sha256(trace.encode()).hexdigest()
            retry_after = response.headers.get("retry-after")
            if retry_after is not None:
                delay = retry_after_seconds(retry_after)
                if math.isfinite(delay):
                    event["retry_after_seconds"] = delay
            try:
                envelope = response.json()
            except (ValueError, UnicodeError, RecursionError):
                envelope = None
            if isinstance(envelope, dict):
                code = number(envelope.get("errorCode"))
                event["error_code"] = code if code is not None and code <= 999999 else None
                for key in ("state", "special"):
                    value = envelope.get(key)
                    event[key] = value if value in (None, "", "ok", "mustlogin") else "unknown"
                raw_message = envelope.get("message") or envelope.get("msg")
                if isinstance(raw_message, str) and raw_message:
                    event["message_hash"] = _message_digest(raw_message)
                data = envelope.get("data")
                event["data_type"] = (
                    "object" if isinstance(data, dict) else "array" if isinstance(data, list)
                    else "null" if data is None else "scalar"
                )
                if isinstance(data, dict):
                    rows = data.get("result")
                    if isinstance(rows, list):
                        event["result_rows"] = len(rows)
                    for key in ("itemTotal", "count", "total", "totalCount"):
                        total = number(data.get(key))
                        if total is not None:
                            event["total"] = total
                            break
                if 200 <= response.status_code < 300:
                    if _login_required(envelope):
                        event["response_kind"] = "login_required"
                        event["denial"] = "login"
                    elif event["error_code"] == 302004:
                        event["response_kind"] = "access_unconfirmed"
                        event["denial"] = "302004"
                    elif envelope.get("errorCode") not in (None, "", 0, "0", False):
                        event["response_kind"] = "business_error"
                    elif event["state"] in (None, "", "ok") and event["result_rows"] is not None:
                        # Shape only: the normal parser still validates every row/total.
                        event["response_kind"] = "rows" if event["result_rows"] else "empty"
            else:
                event["data_type"] = "unknown"
            if response.status_code in {401, 403}:
                event["denial"] = f"http_{response.status_code}"
        logger.info("tyc_investment_attempt %s", json.dumps(event, separators=(",", ":")))
    except Exception:
        # Even a broken logging handler must not hide cancellation or denial.
        pass


def verified_tyc_routes(config: dict[str, Any]) -> list[str]:
    # Legacy pool defaults are not proof of a successful TYC capability check.
    config = {**config, "proxy_pool_nodes": [
        row for row in config.get("proxy_pool_nodes") or []
        if (row.get("capabilities") or {}).get("tyc_ok") is True
    ]}
    return require_proxy_urls(config, capability="tyc_ok")

SEARCH_URL = "/cloud-tempest/web/searchCompanyV4"
INVEST_URL = "/cloud-company-background/company/investListV2"
PARTNER_URL = "/cloud-company-background/companyV2/dim/holderForWeb"

# The investment endpoint allows 60 responses per minute per exit IP. The
# shared PostgreSQL budget keeps the current and previous 60 s buckets and
# decays the previous count by elapsed time, so a burst at the boundary cannot
# become 2x the budget. The process-local fallback keeps the exact sliding
# window because it is cheap there.
INVEST_WINDOW_SECONDS = 60.0
# Retained legacy quota recovery window. A bare 302004 no longer proves that
# this window applies, and does not create a quota strike.
INVEST_QUOTA_RECOVERY_SECONDS = 51.0
# An exit that keeps answering 302004 after a recovery window is not merely
# bursting: double its cooldown on every consecutive strike, up to this cap.
INVEST_QUOTA_STRIKE_MAX_SECONDS = 600.0
# An explicit investment denial (302004, login wall, HTTP 401/403) blocks only
# this page for the rest of its round and cools the exit briefly. The retry
# loop then tries another verified exit. The fixed window is intentionally
# shorter than the per-page backoff so a full round can start on time.
INVEST_DENIAL_COOLDOWN_SECONDS = 60.0
# A page that every verified exit refused in one round is retried after this
# backoff, doubling up to the cap. The page remains pending, so the task cannot
# finish while a denial has not been proven persistent.
INVEST_PAGE_RETRY_BASE_SECONDS = 60.0
INVEST_PAGE_RETRY_MAX_SECONDS = 600.0
# A denial only proves the page impossible when every currently usable exit
# denied it again within this recent window. Two rounds (initial + one retry)
# are required, which is why a single 302004 never terminates a page.
INVEST_PAGE_DENIAL_RECENT_SECONDS = 600.0
INVEST_PAGE_DENIAL_MIN_ROUNDS = 2
# A banned (419) or WAF-marked (418) exit is skipped for this long.
EGRESS_BLOCK_COOLDOWN_SECONDS = 60.0


def _message_digest(message: str) -> str:
    """Bounded, credential-free digest used by attempt and terminal logs."""
    return hashlib.sha256(message.encode("utf-8", "replace")).hexdigest()[:16]


def clean_text(value: str) -> str:
    return re.sub(r"</?em>", "", value)


def normalize_name(value: str) -> str:
    return re.sub(r"\s+", "", clean_text(value)).casefold()


@dataclass(frozen=True)
class Company:
    external_id: str
    name: str
    payload: dict[str, Any]


@dataclass(frozen=True)
class Investment:
    name: str
    external_id: str
    holding_percent: float | None
    payload: dict[str, Any]


@dataclass(frozen=True)
class Shareholder:
    name: str
    holding_percent: float | None
    payload: dict[str, Any]


class TianyanchaLoginRequired(ProviderError):
    """Login wall (state=mustlogin).

    Retrying or changing egress cannot help, so this must never enter the
    generic retry loop.
    """

    retryable = False

    def __init__(self, message: str, *, error_code: str = "") -> None:
        super().__init__(message)
        self.error_code = error_code


class TianyanchaRequestError(ProviderError):
    """An invalid method/endpoint is a request defect, not a failed connection."""

    retryable = False


class TianyanchaAccessUnconfirmed(ProviderError):
    """No business data; the error code alone does not identify the cause."""

    retryable = False
    error_code = "302004"


class TianyanchaAccessDenied(ProviderError):
    retryable = False


class TianyanchaInvestmentPageDenied(ProviderError):
    """One verified exit explicitly refused one investment page.

    This is page-local evidence, not a task-wide pause: the retry loop cools
    the exit briefly and asks another verified exit for the same page.
    """

    retryable = False

    def __init__(
        self,
        message: str,
        *,
        kind: str,
        http_status: int | None = None,
        error_code: str | None = None,
        message_hash: str | None = None,
        route: str | None = None,
    ) -> None:
        super().__init__(message)
        self.kind = kind
        self.http_status = http_status
        self.error_code = error_code
        self.message_hash = message_hash
        self.route = route


@dataclass
class _InvestmentPageDenial:
    route: str
    kind: str
    http_status: int | None
    error_code: str | None
    message_hash: str | None
    at: float
    round: int
    count: int
    finished_at: float


@dataclass
class _InvestmentPageState:
    """Round-local denial evidence for exactly one page.

    ``paused`` is written before the allocation lock on a denial, so a budget
    reservation already queued for this page cannot buy a ticket afterwards.
    It is cleared only when a deliberate retry round starts.
    """

    gid: str
    page: int
    round: int = 0
    attempts: int = 0
    paused: set[str] = field(default_factory=set)
    denials: dict[str, _InvestmentPageDenial] = field(default_factory=dict)
    blocked: set[str] = field(default_factory=set)

    def begin_round(self) -> int:
        self.round += 1
        self.paused.clear()
        return self.round

    def record_denial(self, route: str, denial: "TianyanchaInvestmentPageDenied") -> None:
        previous = self.denials.get(route)
        self.denials[route] = _InvestmentPageDenial(
            route=route,
            kind=denial.kind,
            http_status=denial.http_status,
            error_code=denial.error_code,
            message_hash=denial.message_hash,
            at=_invest_clock(),
            round=self.round,
            count=(previous.count if previous else 0) + 1,
            finished_at=time.time(),
        )


class TianyanchaInvestmentPageExhausted(ProviderError):
    """Every verified exit denied this page again within the recent window."""

    retryable = False

    def __init__(self, message: str, *, evidence: list[dict[str, Any]] | None = None,
                 attempts: int = 0) -> None:
        super().__init__(message)
        self.evidence = evidence or []
        self.error_code = (
            str(self.evidence[-1].get("error_code") or self.evidence[-1].get("kind") or "")
            if self.evidence else ""
        )
        self.attempts = attempts


class TianyanchaInvestmentRoutesPaused(ProviderError):
    """Legacy task-wide pause. Page-local denial rounds replace it."""

    retryable = False


class _InvestmentRouteSkipped(Exception):
    """The pinned exit cannot carry this attempt; try another one."""

    def __init__(self, route: str, delay: float = 0.0, reason: str = "") -> None:
        self.route = route
        self.delay = max(0.0, delay)
        self.reason = reason


class TianyanchaInvestQuotaLimited(ProviderError):
    """Legacy explicit quota signal handled by the investment request loop.

    A bare upstream 302004 is not promoted to this signal: it enters the
    page-local denial retry loop and never invents a quota strike.
    """

    retryable = False

    def __init__(self, message: str, *, error_code: str = "302004", route: str = "") -> None:
        super().__init__(message)
        self.error_code = error_code
        self.route = route


class TianyanchaInvestQuotaExhausted(ProviderError):
    """No usable exit is left for an investment request."""

    retryable = False

    def __init__(self, message: str, *, retry_after: float = 0.0) -> None:
        super().__init__(message)
        self.error_code = "302004"
        self.retry_after = max(0.0, retry_after)


class EgressBanned(ProviderError):
    """HTTP 419 bannedLocation: this exit IP is outside the allowed region."""

    retryable = False

    def __init__(self, message: str, *, route: str = "") -> None:
        super().__init__(message)
        self.route = route


class WafBlocked(ProviderError):
    """HTTP 418 WAF interception page: the request tripped the edge filter."""

    retryable = False

    def __init__(self, message: str, *, route: str = "") -> None:
        super().__init__(message)
        self.route = route


def _provider_message(data: dict[str, Any] | None, fallback: str = "provider error") -> str:
    if not isinstance(data, dict):
        return fallback
    return str(data.get("message") or data.get("msg") or fallback)


def _is_login_required(message: str) -> bool:
    text = message.casefold()
    return any(
        token in text
        for token in ("请登录", "登录后", "未登录", "mustlogin", "需要登陆", "需要登录")
    )


def _response_detail(response: httpx.Response, limit: int = 200) -> str:
    """Keep the original provider wording for diagnosis, including 419/418."""
    try:
        data = response.json()
    except ValueError:
        data = None
    if isinstance(data, dict):
        parts = [
            f"{key}={data[key]}"
            for key in ("state", "errorCode", "special", "message")
            if data.get(key) not in (None, "")
        ]
        if parts:
            return "，".join(parts)
    snippet = re.sub(r"\s+", " ", response.text or "")[:limit]
    return snippet or "无响应正文"


# A banned exit is shared by every provider instance in this process.
_EGRESS_COOLDOWNS: dict[str, float] = {}


def reset_egress_cooldowns() -> None:
    _EGRESS_COOLDOWNS.clear()


def cooldown_egress(route: str, seconds: float = EGRESS_BLOCK_COOLDOWN_SECONDS) -> None:
    if seconds <= 0:
        return
    key = route or ""
    _EGRESS_COOLDOWNS[key] = max(
        _EGRESS_COOLDOWNS.get(key, 0.0), time.monotonic() + seconds
    )


def egress_cooldown_remaining(route: str) -> float:
    return max(0.0, _EGRESS_COOLDOWNS.get(route or "", 0.0) - time.monotonic())


# Process-local per-exit investment budget. This is the fallback when the
# PostgreSQL pool is not configured or the shared budget query fails.
_invest_sent: dict[str, list[float]] = {}
_invest_cooldown_until: dict[str, float] = {}
_invest_quota_strikes: dict[str, int] = {}
_invest_clock: Callable[[], float] = time.monotonic
_invest_sleep: Callable[[float], Awaitable[None]] = asyncio.sleep

# Shared budget bookkeeping. One row per exit, hashed so credentials never
# reach PostgreSQL or logs. A stale row is removed opportunistically at most
# once per hour; the 10 minute threshold is well beyond the 60 s window.
INVEST_SHARED_CLEANUP_INTERVAL_SECONDS = 3600.0
INVEST_SHARED_STALE_SECONDS = 600.0
_invest_limiter: "SharedInvestmentBudget | None" = None


def reset_investment_budget() -> None:
    _invest_sent.clear()
    _invest_cooldown_until.clear()
    _invest_quota_strikes.clear()


def investment_budget() -> int:
    """Planned requests per minute per exit, always below the provider's 60."""
    hard = int(settings.tianyancha_invest_max_per_minute)
    planned = int(settings.tianyancha_invest_budget_per_minute)
    return max(1, min(60, hard, planned))


def _invest_key(route: str) -> str:
    return f"invest:{route or 'direct'}"


def investment_scope(route: str) -> str:
    """Opaque scope key: never persist a proxy URL that may carry credentials."""
    digest = hashlib.sha256((route or "direct").encode("utf-8")).hexdigest()[:16]
    return f"tianyancha:invest:{digest}"


class SharedInvestmentBudget:
    """Two-bucket sliding-window budget stored in PostgreSQL.

    ``claim_provider_rate_slot`` locks the scope row, rolls the current/previous
    buckets, and compares ``used + CEIL(prev_used * remaining_weight)`` against
    the limit. Concurrent API and worker processes therefore serialise on one
    row and cannot overspend. A denied claim returns the time until the next
    slot can open; the caller drops the connection back into the pool and
    sleeps in asyncio instead of holding a row lock.
    """

    def __init__(self, pool: Any) -> None:
        self.pool = pool
        self._last_cleanup = 0.0

    async def claim(self, route: str, *, limit: int | None = None) -> tuple[bool, float]:
        budget = investment_budget() if limit is None else max(1, min(60, int(limit)))
        row = await self.pool.fetchrow(
            "SELECT granted, wait_seconds FROM claim_provider_rate_slot($1, $2, $3)",
            investment_scope(route), budget, INVEST_WINDOW_SECONDS,
        )
        if row is None:
            raise RuntimeError("provider rate slot function returned no row")
        granted = bool(row["granted"])
        delay = max(0.0, float(row["wait_seconds"] or 0.0))
        if granted:
            await self._cleanup_if_due()
        return granted, delay

    async def _cleanup_if_due(self) -> None:
        now = _invest_clock()
        if now - self._last_cleanup < INVEST_SHARED_CLEANUP_INTERVAL_SECONDS:
            return
        self._last_cleanup = now
        try:
            await self.pool.execute(
                "SELECT cleanup_provider_rate_windows($1)", INVEST_SHARED_STALE_SECONDS
            )
        except Exception:  # noqa: BLE001 - a granted slot must survive cleanup trouble
            logger.warning("天眼查共享投资预算清理失败；本轮窗口仍然有效", exc_info=True)


def configure_investment_budget(pool: Any | None) -> None:
    """Attach the API/worker pool used by the cross-process investment budget."""
    global _invest_limiter
    _invest_limiter = SharedInvestmentBudget(pool) if pool is not None else None


def investment_cooldown_remaining(route: str) -> float:
    return max(0.0, _invest_cooldown_until.get(_invest_key(route), 0.0) - _invest_clock())


def cool_down_investment_quota(
    route: str, seconds: float = INVEST_QUOTA_RECOVERY_SECONDS
) -> None:
    key = _invest_key(route)
    _invest_cooldown_until[key] = max(
        _invest_cooldown_until.get(key, 0.0), _invest_clock() + max(0.0, seconds)
    )


def cool_down_investment_denial(route: str) -> None:
    """Keep a denied exit away from every page for one short recovery window.

    The page-local barrier in ``_InvestmentPageState.paused`` is what prevents
    a queued reservation from buying a ticket for the denied page. Cooling the
    exit also stops unrelated pages from immediately re-hitting it, while the
    fixed window keeps the denial retry rounds bounded.
    """
    cool_down_investment_quota(route, INVEST_DENIAL_COOLDOWN_SECONDS)


def investment_quota_strikes(route: str) -> int:
    """Consecutive 302004 answers from one exit; cleared by a clean response."""
    return _invest_quota_strikes.get(_invest_key(route), 0)


def record_investment_quota_strike(route: str) -> float:
    """Cool an exit after 302004, doubling the window on repeat offenders."""
    key = _invest_key(route)
    strikes = _invest_quota_strikes.get(key, 0) + 1
    _invest_quota_strikes[key] = strikes
    seconds = min(
        INVEST_QUOTA_RECOVERY_SECONDS * (2 ** min(strikes - 1, 8)),
        INVEST_QUOTA_STRIKE_MAX_SECONDS,
    )
    cool_down_investment_quota(route, seconds)
    return seconds


def clear_investment_quota_strikes(route: str) -> None:
    _invest_quota_strikes.pop(_invest_key(route), None)


class InvestmentBudgetDeferred(Exception):
    def __init__(self, delay: float) -> None:
        self.delay = max(0.05, delay)


async def reserve_investment_slot(route: str, *, limit: int | None = None, wait: bool = True) -> float:
    """Wait for a free slot in the exit's 60 s window, then spend it.

    Returns the seconds spent waiting, which makes the behavior observable in
    tests and logs. The cross-process budget is authoritative when configured;
    With wait=False a denied claim returns control to the pool allocator.
    A configured database is authoritative: failure must never reset quotas.
    """
    key = _invest_key(route)
    budget = investment_budget() if limit is None else max(1, min(60, int(limit)))
    waited = 0.0
    limiter = _invest_limiter
    if limiter is not None:
        try:
            while True:
                cooldown = _invest_cooldown_until.get(key, 0.0) - _invest_clock()
                if cooldown > 0:
                    if not wait:
                        raise InvestmentBudgetDeferred(cooldown)
                    await _invest_sleep(cooldown)
                    waited += cooldown
                    continue
                granted, delay = await limiter.claim(route, limit=budget)
                if granted:
                    return waited
                delay = max(0.05, delay)
                if not wait:
                    raise InvestmentBudgetDeferred(delay)
                await _invest_sleep(delay)
                waited += delay
        except InvestmentBudgetDeferred:
            raise
        except Exception as exc:
            raise ProviderError("天眼查共享投资预算不可用，查询已暂停") from exc

    while True:
        cooldown = _invest_cooldown_until.get(key, 0.0) - _invest_clock()
        if cooldown > 0:
            if not wait:
                raise InvestmentBudgetDeferred(cooldown)
            await _invest_sleep(cooldown)
            waited += cooldown
            continue
        # No await between the check and the append: asyncio runs this section
        # atomically, so concurrent investment pages cannot overspend a slot.
        now = _invest_clock()
        stamps = [
            stamp
            for stamp in _invest_sent.get(key, [])
            if now - stamp < INVEST_WINDOW_SECONDS
        ]
        if len(stamps) < budget:
            stamps.append(now)
            _invest_sent[key] = stamps
            return waited
        delay = max(0.05, INVEST_WINDOW_SECONDS - (now - stamps[0]))
        if not wait:
            raise InvestmentBudgetDeferred(delay)
        await _invest_sleep(delay)
        waited += delay


def _login_required(data: dict[str, Any]) -> bool:
    state = str(data.get("state") or "").casefold()
    special = str(data.get("special") or "").casefold()
    return (
        state == "mustlogin"
        or special == "mustlogin"
        or _is_login_required(_provider_message(data, ""))
    )


def _validate_envelope(data: dict[str, Any], *, investment: bool = False) -> None:
    """Reject any response that is not a clean ok, including HTTP 200 blocks."""
    raw_code = data.get("errorCode")
    error_code = "" if raw_code in (None, "", 0, "0", False) else str(raw_code)
    message = _provider_message(data, "provider error")
    if _login_required(data):
        detail = f"errorCode={error_code}" if error_code else f"state={data.get('state')}"
        message_text = f"天眼查明确要求登录（{detail}）：{message}"
        if investment:
            raise TianyanchaInvestmentPageDenied(
                message_text, kind="login", error_code=error_code or None,
                message_hash=_message_digest(message))
        raise TianyanchaLoginRequired(message_text, error_code=error_code)
    if error_code:
        if error_code == "302004":
            # Neither the endpoint nor this code proves a quota or login wall.
            # For investments it is one exit's refusal of this page: the retry
            # loop asks another verified exit and only terminates after every
            # exit denied the page again in a recent round.
            message_text = f"天眼查未取得业务数据（业务码 302004），具体原因未确认：{message}"
            if investment:
                raise TianyanchaInvestmentPageDenied(
                    message_text, kind="302004", error_code=error_code,
                    message_hash=_message_digest(message))
            raise TianyanchaAccessUnconfirmed(message_text)
        raise ProviderError(f"天眼查业务错误（errorCode={error_code}）：{message}")
    state = data.get("state")
    if state is not None and state not in ("", "ok"):
        if _login_required(data):
            message_text = f"天眼查需要登录（state={state}）：{message}"
            if investment:
                raise TianyanchaInvestmentPageDenied(
                    message_text, kind="login",
                    message_hash=_message_digest(message))
            raise TianyanchaLoginRequired(message_text)
        raise ProviderError(f"天眼查返回异常状态（state={state}）：{message}")


def search_payload(keyword: str, *, page_size: int = 20) -> dict[str, str]:
    return {"key": keyword, "pageNum": "1", "pageSize": str(page_size),
            "referer": "search", "sortType": "0", "word": keyword}


def parse_search_response(data: dict[str, Any]) -> list[Company]:
    """The same business envelope/schema is required for searches and probes."""
    _validate_envelope(data)
    payload = data.get("data")
    if not isinstance(payload, dict):
        raise ProviderError(
            "天眼查搜索响应缺少 data 对象"
            f"（state={data.get('state')!r}，traceId={data.get('traceId')!r}），"
            "不能当成没有匹配企业"
        )
    rows = payload.get("companyList")
    if not isinstance(rows, list):
        reason = payload.get("emptyResultInfo") or data.get("message") or "字段缺失"
        raise ProviderError(
            "天眼查搜索响应缺少 companyList 列表"
            f"（state={data.get('state')!r}，{reason}），不能当成没有匹配企业"
        )
    candidates = []
    for item in rows:
        if not isinstance(item, dict):
            raise ProviderError("天眼查搜索响应 companyList 中存在非对象条目")
        external_id = str(item.get("id") or item.get("graphId") or item.get("cid") or "")
        name = clean_text(str(item.get("name") or item.get("companyName") or ""))
        if external_id and name:
            candidates.append(Company(external_id, name, item))
    return candidates


class AnonymousTianyancha:
    """Tianyancha CAPI equity reader; no Cookie or auth headers are sent."""

    id = "tianyancha"
    label = "天眼查"

    def __init__(
        self,
        base_url: str,
        timeout: float = 20.0,
        retries: int = 4,
        proxy: str | list[str] = "",
        transport_factory: Callable[[str], httpx.AsyncBaseTransport | None] | None = None,
        config_loader: Callable[[], Awaitable[dict[str, Any]]] | None = None,
    ) -> None:
        if isinstance(proxy, str):
            self._proxy_routes = [proxy] if proxy else []
        else:
            self._proxy_routes = list(dict.fromkeys(route for route in proxy if route))
        self._proxy_index = 0
        self._config_loader = config_loader
        self._refresh_lock = asyncio.Lock()
        self._refresh_after = 0.0
        self._refresh_error: Exception | None = None
        self._closed = False
        # One client per exit. The exit that pays for a slot is therefore the
        # exit that carries the request: sharing one client with a round-robin
        # transport made the budget and cooldown keys point at an exit that
        # never sent anything.
        self._clients: dict[str, httpx.AsyncClient] = {}
        self._transport_factory = transport_factory
        self._base_url = base_url.rstrip("/")
        self._timeout = timeout
        self._headers = {
            "User-Agent": (
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.6367.60 Safari/537.36"
            ),
            "Accept": "text/html,application/json,application/xhtml+xml, image/jxr, */*",
            "Version": "TYC-Web",
            "Content-Type": "application/json",
            "Origin": "https://www.tianyancha.com",
            "Referer": "https://www.tianyancha.com/",
        }
        self._client_lock = asyncio.Lock()
        self._allocation_lock = asyncio.Lock()
        # Investment denials are page-local. The retry loop keeps its evidence
        # on one request; only the short exit cooldown is shared by pages.
        self._retired_clients: list[httpx.AsyncClient] = []
        self._client_users: dict[httpx.AsyncClient, int] = {}
        self.retries = max(0, retries)
        # After one query has exhausted its immediate attempts, the collector
        # retries only that failed company once at the end of the queue.
        self.failed_company_retries = 1

    async def refresh_routes(self) -> None:
        """Share one bounded-age capability snapshot across pages and companies.

        Capability writes intentionally do not change the configuration revision;
        compare the eligible routes themselves, never just updated_at. Budgets
        and cooldowns belong to routes and survive removal and restoration.
        """
        if self._closed:
            raise ProviderError("天眼查客户端已关闭")
        if self._config_loader is None:
            return
        async with self._refresh_lock:
            if time.monotonic() >= self._refresh_after:
                try:
                    config = await self._config_loader()
                    try:
                        routes = verified_tyc_routes(config)
                    except ProxyPoolError:
                        routes = []
                    async with self._allocation_lock:
                        self._proxy_routes = routes
                        self._proxy_index %= max(1, len(routes))
                        for route in list(self._clients):
                            if route not in routes:
                                self._retired_clients.append(self._clients.pop(route))
                    self._refresh_error = None
                except Exception as exc:
                    # A failed refresh cannot authorize stale/revoked routes.
                    self._refresh_error = exc
                self._refresh_after = time.monotonic() + 1.0
                for client in list(self._retired_clients):
                    if not self._client_users.get(client):
                        await client.aclose()
                        if client in self._retired_clients:
                            self._retired_clients.remove(client)
            if self._closed:
                raise ProviderError("天眼查客户端已关闭")
            if self._refresh_error is not None:
                raise ProviderError("无法刷新天眼查代理配置") from self._refresh_error
            if not self._proxy_routes:
                raise ProviderError("没有通过天眼查验证的可用代理")

    @property
    def current_proxy(self) -> str:
        return self._proxy_routes[self._proxy_index % len(self._proxy_routes)] if self._proxy_routes else ""

    @property
    def client(self) -> httpx.AsyncClient:
        """Client bound to the currently selected exit."""
        return self._client_for(self.current_proxy)

    @client.setter
    def client(self, value: httpx.AsyncClient) -> None:
        # Tests and callers that replace the client replace exactly one exit;
        # every other exit keeps its own pinned client.
        self._clients[self.current_proxy] = value

    def _make_client(self, route: str = "") -> httpx.AsyncClient:
        client_headers = dict(self._headers)
        factory = self._transport_factory
        transport = factory(route) if factory is not None else None
        if transport is not None:
            return httpx.AsyncClient(
                base_url=self._base_url,
                timeout=self._timeout,
                headers=client_headers,
                transport=transport,
                trust_env=False,
                follow_redirects=True,
            )
        from app.runtime import make_client
        return make_client(
            base_url=self._base_url,
            timeout=self._timeout,
            proxy=route,
            headers=client_headers,
        )

    def _client_for(self, route: str) -> httpx.AsyncClient:
        """Return the client pinned to ``route``, creating it on first use.

        Synchronous on purpose: no await separates the exit chosen for the
        budget ticket from the client that carries the request, so a rotation
        in another task cannot swap the exit underneath it.
        """
        if self._closed or (self._config_loader and route not in self._proxy_routes):
            raise ProviderError("天眼查客户端已关闭或代理已撤销")
        client = self._clients.get(route)
        if client is None:
            client = self._make_client(route)
            self._clients[route] = client
        return client

    def _route_is_usable(self, index: int, *, investment: bool = False) -> bool:
        route = self._proxy_routes[index]
        if egress_cooldown_remaining(route) > 0:
            return False
        return not (investment and investment_cooldown_remaining(route) > 0)

    def _select_route_index(self, *, investment: bool = False) -> int | None:
        """First exit to the right of the cursor that may send right now."""
        count = len(self._proxy_routes)
        for offset in range(count):
            index = (self._proxy_index + offset) % count
            if self._route_is_usable(index, investment=investment):
                return index
        return None

    def _next_route_index(self) -> int:
        """Advance to the next exit, skipping any still inside a ban cooldown."""
        count = len(self._proxy_routes)
        for offset in range(1, count + 1):
            index = (self._proxy_index + offset) % count
            if self._route_is_usable(index):
                return index
        return (self._proxy_index + 1) % count

    def _select_uncooled_invest_route(self) -> str | None:
        """Return an exit outside every cooldown, or None if none is usable."""
        if not self._proxy_routes:
            return ""
        index = self._select_route_index(investment=True)
        if index is None:
            return None
        self._proxy_index = index
        return self._proxy_routes[index]

    def _select_invest_route(self) -> str:
        """Pin one exit for an investment page and return it.

        Exits cooling down after a 302004 are skipped so the next page does not
        walk straight back into the wall. When every exit is cooling, prefer
        one that only burned its minute quota (waiting recovers it) over one
        that is still banned. Used only by callers that deliberately wait for
        the cooldown; the request retry loop uses the uncooled selector."""
        route = self._select_uncooled_invest_route()
        if route is not None:
            return route
        allowed = [
            index for index in range(len(self._proxy_routes))
            if egress_cooldown_remaining(self._proxy_routes[index]) <= 0
        ]
        if allowed:
            index = min(allowed, key=lambda item: investment_cooldown_remaining(self._proxy_routes[item]))
            self._proxy_index = index
        return self.current_proxy

    def _usable_invest_routes(self) -> list[str]:
        if not self._proxy_routes:
            return [] if self._config_loader else [""]
        return [
            route for index, route in enumerate(self._proxy_routes)
            if self._route_is_usable(index, investment=True)
        ]

    @property
    def investment_concurrency(self) -> int:
        # Retain the configured small page window for high-latency single
        # exits, then grow with healthy pool capacity to the resource ceiling.
        return min(settings.provider_request_concurrency, max(16, len(self._usable_invest_routes()) * 2))

    @property
    def page_concurrency(self) -> int:
        return min(settings.provider_page_concurrency, max(4, len(self._usable_invest_routes()) // 3))

    async def _reserve_invest_route(
        self, *, wait: bool = True, route: str | None = None,
        page: _InvestmentPageState | None = None,
    ) -> str:
        """Buy one budget ticket, optionally on a page-selected exit.

        A page retry pins the exit so the ticket and the packet always belong
        to that exit. Cooldown or a page-local pause returns control to the
        page loop through ``_InvestmentRouteSkipped`` instead of sleeping on a
        route the page has already refused. Budget denial keeps the existing
        ``InvestmentBudgetDeferred`` contract.
        """
        if route is not None:
            return await self._reserve_pinned_invest_route(route, wait=wait, page=page)
        while True:
            await self.refresh_routes()
            waits: list[float] = []
            cooling: list[float] = []
            async with self._allocation_lock:
                routes = self._proxy_routes or [""]
                for offset in range(len(routes)):
                    index = (self._proxy_index + offset) % len(routes)
                    candidate = routes[index]
                    if page is not None and candidate in page.paused:
                        continue
                    egress = egress_cooldown_remaining(candidate)
                    if egress > 0:
                        # A 419/WAF ban is not denial evidence for this page.
                        # Skip it instead of making the page wait for an hour.
                        if page is not None:
                            continue
                        cooling.append(egress)
                        continue
                    remaining = investment_cooldown_remaining(candidate)
                    if remaining:
                        cooling.append(remaining)
                        continue
                    try:
                        await reserve_investment_slot(candidate, wait=False)
                    except InvestmentBudgetDeferred as exc:
                        waits.append(exc.delay)
                        continue
                    # Advance on every paid physical attempt, including success.
                    self._proxy_index = (index + 1) % len(routes)
                    return candidate
                if not waits and not cooling:
                    raise self._invest_quota_exhausted()
            # No connection, allocation lock or HTTP semaphore while waiting.
            delay = min([*waits, *cooling])
            if not wait:
                raise InvestmentBudgetDeferred(delay)
            await _invest_sleep(min(delay, 1.0) if self._config_loader else delay)

    async def _reserve_pinned_invest_route(
        self, route: str, *, wait: bool, page: _InvestmentPageState | None,
    ) -> str:
        while True:
            await self.refresh_routes()
            delay = 0.0
            async with self._allocation_lock:
                routes = self._proxy_routes or [""]
                if route not in routes:
                    raise _InvestmentRouteSkipped(route, reason="missing")
                if page is not None and route in page.paused:
                    raise _InvestmentRouteSkipped(route, reason="paused")
                egress = egress_cooldown_remaining(route)
                cooling = investment_cooldown_remaining(route)
                if egress > 0 or cooling > 0:
                    remaining = max(egress, cooling)
                    if not wait:
                        raise _InvestmentRouteSkipped(
                            route, remaining, reason="egress" if egress >= cooling else "cooling"
                        )
                    delay = remaining
                else:
                    try:
                        await reserve_investment_slot(route, wait=False)
                    except InvestmentBudgetDeferred as exc:
                        if not wait:
                            raise
                        delay = exc.delay
                    else:
                        index = routes.index(route)
                        self._proxy_index = (index + 1) % len(routes)
                        return route
            await _invest_sleep(min(delay, 1.0) if self._config_loader else delay)

    def _investment_wait_seconds(self) -> float:
        routes = self._proxy_routes or [""]
        waits = [
            max(egress_cooldown_remaining(route), investment_cooldown_remaining(route))
            for route in routes
        ]
        positive = [wait for wait in waits if wait > 0]
        return min(positive) if positive else 0.0

    def _invest_quota_exhausted(self) -> ProviderError:
        wait = self._investment_wait_seconds()
        usable = self._usable_invest_routes()
        if not usable:
            message = (
                "所有出口投资配额或冷却尚未恢复，"
                f"{max(1, math.ceil(wait))} 秒后重试"
            )
        else:
            limit = max(1, min(10, int(settings.tianyancha_invest_quota_retries)))
            message = (
                f"天眼查投资配额重试已达上限（{limit} 次），"
                f"仍有 {len(usable)} 个出口未冷却，"
                f"{max(1, math.ceil(wait))} 秒后重试"
            )
        return TianyanchaInvestQuotaExhausted(message, retry_after=wait)

    async def _rotate_proxy(self) -> None:
        if self._closed or not self._proxy_routes:
            return
        # Every exit already owns a client, so with several routes switching
        # the cursor is enough. With one route there is nothing to switch to:
        # rebuild the connection so a stale keep-alive tunnel is dropped.
        # Do not close the replaced client immediately: a concurrent request
        # may still be reading from it.
        async with self._client_lock:
            if len(self._proxy_routes) > 1:
                self._proxy_index = self._next_route_index()
                return
            route = self._proxy_routes[0]
            previous = self._client_for(route)
            self._clients[route] = self._make_client(route)
            in_use = self._client_users.get(previous, 0) > 0
            if in_use:
                self._retired_clients.append(previous)
        if not in_use:
            await previous.aclose()

    async def close(self) -> None:
        self._closed = True
        async with self._client_lock:
            clients = list(self._clients.values())
            self._clients = {}
            clients.extend(self._retired_clients)
            self._retired_clients = []
        for client in clients:
            if self._client_users.get(client):
                self._retired_clients.append(client)
            else:
                await client.aclose()

    async def reset_after_failure(self) -> None:
        """Open a fresh proxy tunnel before retrying only the failed company."""
        await self._rotate_proxy()

    async def _request(self, method: str, path: str, **kwargs: Any) -> dict[str, Any]:
        await self.refresh_routes()
        if path == INVEST_URL:
            return await self._request_investment(method, path, **kwargs)
        attempts = min(max(1, len(self._proxy_routes)), settings.tianyancha_invest_quota_retries + 1)
        for attempt in range(attempts):
            try:
                return await self._send(method, path, **kwargs)
            except EgressBanned:
                if attempt + 1 == attempts:
                    raise

    async def _request_investment(
        self, method: str, path: str, **kwargs: Any
    ) -> dict[str, Any]:
        """Send one investment page until it succeeds or denial is proven.

        A round tries every currently usable verified exit at most once. The
        page is never failed on the first refusal: another exit is asked, and
        when the whole round refuses, the same page is retried after a real
        backoff. The task therefore stays pending while a denial is not yet
        proven persistent. Only two recent full-refusal rounds, a success, or
        task cancellation end it.
        """
        body = kwargs.get("json") or {}
        gid = str(body.get("gid") or "")
        try:
            page_number = int(str(body.get("pageNum") or "1"))
        except ValueError:
            page_number = 0
        state = _InvestmentPageState(gid=gid, page=page_number)
        started = _invest_clock()
        last_block: ProviderError | None = None

        while True:
            await self.refresh_routes()
            routes = list(self._proxy_routes or [""])
            state.begin_round()
            waits: list[float] = []

            while True:
                try:
                    # The generic reservation picks the next fair exit under
                    # the allocation lock, skips this page's denied routes and
                    # buys exactly one ticket. Retries of one page therefore
                    # never switch to a second packet in flight.
                    return await self._send(
                        method, path, _page=state,
                        _defer_budget=True, **kwargs,
                    )
                except TianyanchaInvestmentPageDenied as denial:
                    # _send recorded the page-local pause and cooled the exit
                    # before acquiring the allocation lock. Only this page's
                    # next round may use that exit again.
                    denied_route = denial.route
                    state.record_denial(denied_route, denial)
                    continue
                except _InvestmentRouteSkipped as skipped:
                    if skipped.reason == "cooling" and skipped.delay > 0:
                        waits.append(skipped.delay)
                    continue
                except InvestmentBudgetDeferred as deferred:
                    # Every remaining exit is budget- or cooldown-blocked. The
                    # round is over; wait for the earliest legal slot.
                    waits.append(deferred.delay)
                    break
                except TianyanchaInvestQuotaExhausted:
                    # No exit outside this page's denial set is available.
                    break
                except EgressBanned as blocked:
                    # A 419 exit is not a denial of this page. Remember it for
                    # this round and keep the remaining exits moving. A 418 WAF
                    # answer remains terminal, as before.
                    last_block = blocked
                    state.blocked.add(blocked.route)
                    continue
                except TianyanchaInvestQuotaLimited:
                    # Legacy signal; _send already cooled the exit.
                    continue
                except CancelledError:
                    raise
                except ProviderRateLimited:
                    raise
                except ProviderError:
                    raise

            live_routes = [route for route in routes if egress_cooldown_remaining(route) <= 0]
            if not live_routes:
                if last_block is not None:
                    raise last_block
                raise self._invest_quota_exhausted()

            if (
                state.round >= INVEST_PAGE_DENIAL_MIN_ROUNDS
                and self._page_denials_are_persistent(state, live_routes)
            ):
                evidence = self._page_denial_evidence(state)
                self._log_investment_page_terminal(state, started, evidence)
                raise TianyanchaInvestmentPageExhausted(
                    "天眼查投资页面在本轮所有可用出口被明确拒绝"
                    "（含 302004 与 HTTP 401/403），"
                    f"退避重试后仍全部拒绝（{state.round} 轮，{state.attempts} 次物理尝试）；"
                    "逐次尝试和出口证据已记录",
                    evidence=evidence,
                    attempts=state.attempts,
                )

            denied_this_round = any(
                record.round == state.round for record in state.denials.values()
            )
            if denied_this_round:
                delay = min(
                    INVEST_PAGE_RETRY_BASE_SECONDS * (2 ** min(max(0, state.round - 1), 8)),
                    INVEST_PAGE_RETRY_MAX_SECONDS,
                )
                if waits:
                    delay = max(delay, min(waits))
            else:
                # Budget/cooldown wait, not a denial backoff: wake at the
                # earliest legal slot so a healthy exit is not delayed. With a
                # live config loader, poll at most once per second so a newly
                # verified exit can wake this page without resetting budgets.
                delay = min(waits) if waits else INVEST_PAGE_RETRY_BASE_SECONDS
                if self._config_loader:
                    delay = min(delay, 1.0)
            delay = max(0.05, delay)
            try:
                logger.info(
                    "tyc_investment_page_retry %s",
                    json.dumps({
                        "gid": state.gid, "page": state.page, "round": state.round,
                        "delay_seconds": round(delay, 3),
                        "routes": len(routes), "denied_routes": len(state.denials),
                        "blocked_routes": len(state.blocked),
                    }, separators=(",", ":")),
                )
            except Exception:
                # Diagnostics never replace the retry itself.
                pass
            await _invest_sleep(delay)

    def _mark_investment_denial_sync(
        self, route: str, page: _InvestmentPageState | None
    ) -> None:
        """Write the barrier before the lock, exactly once per denial."""
        if page is not None:
            page.paused.add(route)
        cool_down_investment_denial(route)

    async def _record_investment_denial(
        self, route: str, page: _InvestmentPageState | None
    ) -> None:
        self._mark_investment_denial_sync(route, page)
        async with self._allocation_lock:
            # A reservation queued on this lock has not paid yet; it must see
            # the pause/cooldown after acquiring it. A claim already inside the
            # lock is admitted and still finishes normally.
            self._mark_investment_denial_sync(route, page)

    def _page_denials_are_persistent(
        self, state: _InvestmentPageState, routes: list[str]
    ) -> bool:
        if not routes or not state.denials:
            return False
        now = _invest_clock()
        for route in routes:
            record = state.denials.get(route)
            if record is None:
                return False
            if record.count < INVEST_PAGE_DENIAL_MIN_ROUNDS:
                return False
            if record.round != state.round:
                return False
            if now - record.at > INVEST_PAGE_DENIAL_RECENT_SECONDS:
                return False
        return True

    def _page_denial_evidence(self, state: _InvestmentPageState) -> list[dict[str, Any]]:
        return [
            {
                "scope": investment_scope(record.route),
                "kind": record.kind,
                "http_status": record.http_status,
                "error_code": record.error_code,
                "message_hash": record.message_hash,
                "denied_at": round(record.finished_at, 6),
                "round": record.round,
                "consecutive_denials": record.count,
            }
            for _, record in sorted(state.denials.items())
        ]

    def _log_investment_page_terminal(
        self, state: _InvestmentPageState, started: float, evidence: list[dict[str, Any]]
    ) -> None:
        event = {
            "gid": state.gid[:64],
            "page": state.page,
            "rounds": state.round,
            "physical_attempts": state.attempts,
            "elapsed_ms": round((_invest_clock() - started) * 1000, 3),
            "routes": len(evidence),
            "evidence": evidence,
        }
        try:
            logger.warning(
                "tyc_investment_page_terminal %s",
                json.dumps(event, separators=(",", ":")),
            )
        except Exception:
            # The terminal exception and its evidence remain authoritative.
            pass

    async def _send(
        self, method: str, path: str, *, route: str | None = None,
        _page: _InvestmentPageState | None = None,
        _defer_budget: bool = False, **kwargs: Any,
    ) -> dict[str, Any]:
        attempts = max(1, self.retries + 1)
        last_error: Exception | None = None
        # A caller that supplied a route keeps it for every retry of this
        # request. Only a direct _send call without a pinned route may read the
        # mutable current_proxy.
        explicit_route = route
        for attempt in range(attempts):
            try:
                if path == INVEST_URL:
                    while True:
                        try:
                            response, route = await self._investment_packet(
                                method, path, route=explicit_route, page=_page, **kwargs)
                            break
                        except InvestmentBudgetDeferred as exc:
                            if _defer_budget:
                                raise
                            # The decorated packet call has released its HTTP
                            # semaphore before this wait. No early-paid ticket
                            # can sit in a connection queue past its window.
                            await _invest_sleep(min(exc.delay, 1.0) if self._config_loader else exc.delay)
                else:
                    response, route = await self._physical_request(explicit_route, method, path, **kwargs)
                if response.status_code == 405:
                    detail = f"天眼查请求方法或端点错误（HTTP 405，{method} {path}），本次请求已停止"
                    logger.warning("%s", detail)
                    raise TianyanchaRequestError(detail)
                if response.status_code == 419 or "bannedLocation" in response.text[:2048]:
                    raise EgressBanned(
                        f"天眼查出口被地域封禁（HTTP 419）：{_response_detail(response)}",
                        route=route,
                    )
                if response.status_code == 418:
                    raise WafBlocked(
                        f"天眼查 WAF 拦截（HTTP 418）：{_response_detail(response)}",
                        route=route,
                    )
                if response.status_code in {401, 403}:
                    if path == INVEST_URL:
                        raise TianyanchaInvestmentPageDenied(
                            f"天眼查投资页访问被拒绝（HTTP {response.status_code}）",
                            kind=f"http_{response.status_code}",
                            http_status=response.status_code,
                            message_hash=_message_digest(_response_detail(response)),
                            route=route,
                        )
                    raise TianyanchaAccessDenied(f"天眼查访问被拒绝（HTTP {response.status_code}），本次请求已停止")
                if response.status_code in {433, 500, 501, 502, 503, 504, 521}:
                    raise ProviderError(f"Tianyancha request rejected (HTTP {response.status_code})")
                response.raise_for_status()
                try:
                    data = response.json()
                except ValueError as exc:
                    raise ProviderError("Tianyancha returned an invalid JSON response") from exc
                if not isinstance(data, dict):
                    raise ProviderError("Tianyancha returned an invalid response")
                _validate_envelope(data, investment=path == INVEST_URL)
                if path == INVEST_URL:
                    clear_investment_quota_strikes(route)
                return data
            except TianyanchaInvestmentPageDenied as denial:
                if path == INVEST_URL:
                    denial.route = route
                    await self._record_investment_denial(route, _page)
                raise
            except (EgressBanned, WafBlocked) as exc:
                # Do not retry and do not pause: repeat the same request
                # elsewhere right away, but remember the bad exit.
                cooldown_egress(exc.route, 3600 if isinstance(exc, EgressBanned) else EGRESS_BLOCK_COOLDOWN_SECONDS)
                if path != INVEST_URL or len(self._proxy_routes) <= 1:
                    await self._rotate_proxy()
                raise
            except TianyanchaInvestQuotaLimited:
                if path == INVEST_URL:
                    # Per-exit quota: cool it with an escalating strike window.
                    # _request_investment chooses the next exit.
                    record_investment_quota_strike(route)
                raise
            except (TianyanchaLoginRequired, TianyanchaAccessDenied):
                if path == INVEST_URL:
                    # Fallback for any caller still raising the legacy denial
                    # types: record the refusal before waiting for the
                    # allocation lock, exactly like the page-denied path.
                    await self._record_investment_denial(route, _page)
                raise
            except (TianyanchaInvestQuotaExhausted, TianyanchaRequestError,
                    TianyanchaAccessUnconfirmed, TianyanchaInvestmentRoutesPaused,
                    TianyanchaInvestmentPageExhausted):
                raise
            except ProviderRateLimited:
                raise
            except (httpx.HTTPError, ValueError, ProviderError) as exc:
                last_error = exc if isinstance(exc, ProviderError) else ProviderError(str(exc))
                if attempt >= attempts - 1:
                    break
                # A transport/business retry of an investment page asks the
                # next verified exit, as before. Only an explicit route for a
                # non-investment request stays pinned. The first attempt of a
                # page still uses the page-selected exit.
                if path == INVEST_URL:
                    explicit_route = None
                if path != INVEST_URL or len(self._proxy_routes) <= 1:
                    await self._rotate_proxy()
                await asyncio.sleep(min(3.0, 0.25 * (2 ** min(attempt, 3))))
        detail = str(last_error or "unknown error")
        raise ProviderError(f"Tianyancha request failed after {attempts} attempts: {detail}") from last_error

    @bounded_request
    async def _physical_request(self, route, method, path, **kwargs):
        await self.refresh_routes()
        route = self.current_proxy if route is None else route
        if self._config_loader and route not in self._proxy_routes:
            raise ProviderError("天眼查代理已撤销")
        return await self._raw_request(self._client_for(route), method, path, **kwargs), route

    @bounded_request
    async def _investment_packet(
        self, method, path, *, route: str | None = None,
        page: _InvestmentPageState | None = None, **kwargs,
    ):
        route = await self._reserve_invest_route(wait=False, route=route, page=page)
        if page is not None:
            page.attempts += 1
        response = await self._raw_request(
            self._client_for(route), method, path, _investment_route=route, **kwargs)
        return response, route

    async def _raw_request(self, client, method, path, *, _investment_route=None, **kwargs):
        # Redirects would send unbudgeted packets; surface them for recovery.
        self._client_users[client] = self._client_users.get(client, 0) + 1
        try:
            response = None
            outcome = "transport_error"
            started = time.monotonic()
            try:
                response = await client.request(method, path, follow_redirects=False, **kwargs)
                outcome = "response"
            except CancelledError:
                outcome = "cancelled"
                raise
            finally:
                if _investment_route is not None:
                    _log_investment_attempt(
                        _investment_route, kwargs.get("json", {}), started, response, outcome)
        finally:
            self._client_users[client] -= 1
            if not self._client_users[client]:
                del self._client_users[client]
                if client in self._retired_clients:
                    self._retired_clients.remove(client)
                    await client.aclose()
        if response.status_code == 429:
            retry_after = response.headers.get("retry-after", "60")
            limited = ProviderRateLimited("天眼查请求频率受限 (HTTP 429)", retry_after)
            limited.delay = max(limited.delay, retry_after_seconds(retry_after))
            raise limited
        return response

    async def search(self, keyword: str) -> tuple[Company, list[Company]]:
        data = await self._request(
            "POST",
            SEARCH_URL,
            json=search_payload(keyword),
        )
        candidates = parse_search_response(data)
        if not candidates:
            reason = data["data"].get("searchVersion") or data.get("message") or "no companyList"
            raise ProviderError(f"No Tianyancha company matched {keyword!r}: {reason}")
        normalized = normalize_name(keyword)
        selected = next((item for item in candidates if normalize_name(item.name) == normalized), candidates[0])
        return selected, candidates

    async def investments(self, external_id: str, page: int = 1) -> tuple[list[Investment], int | None]:
        data = await self._request(
            "POST",
            INVEST_URL,
            params={"_": str(int(time.time()))},
            json={
                "category": "-100",
                "percentLevel": "-100",
                "province": "-100",
                "gid": external_id,
                "pageSize": "100",
                "pageNum": str(page),
            },
        )
        payload = data.get("data")
        if not isinstance(payload, dict):
            raise ProviderError(
                "天眼查投资响应缺少 data 对象，不能当成没有对外投资"
            )
        rows = payload.get("result")
        if not isinstance(rows, list):
            raise ProviderError(
                "天眼查投资响应缺少 result 列表，不能当成没有对外投资"
            )
        total = _first_int(payload, "itemTotal", "count", "total", "totalCount")
        if total is not None:
            if page == 1 and total > 0 and not rows:
                raise ProviderError(
                    f"天眼查投资响应自相矛盾：total={total} 但首页为空，结果不可信"
                )
            if page == 1 and total < len(rows):
                raise ProviderError(
                    f"天眼查投资响应自相矛盾：total={total} 少于首页条数 {len(rows)}"
                )
        values = []
        for row in rows:
            if not isinstance(row, dict):
                raise ProviderError("天眼查投资响应 result 中存在非对象条目")
            name = clean_text(str(row.get("name") or row.get("companyName") or ""))
            child_id = str(row.get("id") or row.get("graphId") or row.get("cid") or "")
            if not name or not child_id:
                raise ProviderError(
                    f"天眼查投资响应条目缺少 id 或 name：{str(row)[:200]}"
                )
            values.append(Investment(name, child_id, _number(row.get("percent")), row))
        return values, total

    async def shareholders(self, external_id: str, page: int = 1) -> tuple[list[Shareholder], int | None]:
        data = await self._request(
            "POST",
            PARTNER_URL,
            params={"_": str(int(time.time()))},
            json={
                "percentLevel": "-100",
                "sortField": "capitalAmount",
                "sortType": "-100",
                "gid": external_id,
                "pageSize": "100",
                "pageNum": str(page),
            },
        )
        payload = data.get("data")
        if not isinstance(payload, dict):
            raise ProviderError("天眼查股东响应缺少 data 对象，不能当成没有股东")
        rows = payload.get("result")
        if not isinstance(rows, list):
            raise ProviderError("天眼查股东响应缺少 result 列表，不能当成没有股东")
        total = _first_int(payload, "itemTotal", "count", "total", "totalCount")
        values = []
        for row in rows:
            if not isinstance(row, dict):
                raise ProviderError("天眼查股东响应 result 中存在非对象条目")
            name = clean_text(str(row.get("name") or row.get("holderName") or row.get("finalHolderName") or ""))
            if not name:
                raise ProviderError(
                    f"天眼查股东响应条目缺少 name：{str(row)[:200]}"
                )
            values.append(Shareholder(name, _number(row.get("finalBenefitShares") or row.get("percent")), row))
        return values, total

    async def all_pages(self, fetch, page_size: int = 100, max_pages: int | None = None):
        # Never crawl without an absolute page ceiling: a source that keeps
        # answering "full page" forever must end as an explicitly incomplete
        # result, not as an endless or silently truncated run.
        limit = settings.tianyancha_max_pages if max_pages is None else max_pages
        return await all_pages(fetch, label=self.label, page_size=page_size, max_pages=limit,
                               concurrency=lambda: self.page_concurrency)



def _first_int(value: Any, *keys: str) -> int | None:
    return reported_total(value, *keys) if isinstance(value, dict) else None


def _number(value: Any) -> float | None:
    if value is None or value == "":
        return None
    try:
        return float(str(value).rstrip("%"))
    except ValueError:
        return None
