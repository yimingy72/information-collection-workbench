import { useEffect, useState } from "react";
import { ApiError, collectionEventUrl, getPipeline, getQuery, getRun, getSubdomainResults, getSubdomainRun, subdomainEventUrl } from "../api";
import { errorText, isTerminal } from "../components/ui";
import type {
  CollectionDelta,
  HistoryKind,
  IcpRow,
  InvestmentRow,
  Pipeline,
  QueryView,
  Run,
  SubdomainResult,
  SubdomainResults,
  SubdomainRun,
} from "../types";

export const STREAM_RETRY_LIMIT = 3;
export const PIPELINE_REFRESH_MS = 4000;
export const isGoneStatus = (status?: number) => status === 404 || status === 410;
/** 1s, 2s, 4s... capped at 8s; callers stop after STREAM_RETRY_LIMIT. */
export const streamRetryDelay = (attempt: number) =>
  Math.min(8000, 1000 * 2 ** Math.max(0, attempt));

const investmentKey = (row: InvestmentRow) =>
  [row.parent_name, row.child_name, row.depth, row.holding_percent].join("\0");
const icpKey = (row: IcpRow) =>
  [row.unit_name, row.main_licence, row.service_licence, row.domain].join("\0");

function mergeRows<T extends { source: string }>(
  current: T[],
  incoming: T[],
  key: (row: T) => string,
) {
  const map = new Map(current.map((row) => [key(row), row]));
  for (const row of incoming) {
    const prior = map.get(key(row));
    const source = [
      ...new Set(
        `${prior?.source ?? ""}、${row.source}`.split(/[、,]/).filter(Boolean),
      ),
    ].join("、");
    map.set(key(row), { ...prior, ...row, source });
  }
  return [...map.values()];
}

export function useTaskStream(kind: HistoryKind, id: string) {
  const [run, setRun] = useState<Run | SubdomainRun>();
  const [query, setQuery] = useState<QueryView>();
  const [results, setResults] = useState<SubdomainResults>();
  const [pipeline, setPipeline] = useState<Pipeline>();
  const [connection, setConnection] = useState<
    "loading" | "live" | "reconnecting" | "ended"
  >("loading");
  const [error, setError] = useState<string>();
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let active = true;
    let source: EventSource | undefined;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    let progressTimer: ReturnType<typeof setInterval> | undefined;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    let recovering = false;
    let pipelineBusy = false;
    let lastPipelineAt = 0;
    const requestController = new AbortController();
    const pendingResults = new Map<number, SubdomainResult>();
    const pendingInvestments: InvestmentRow[] = [];
    const pendingIcp: IcpRow[] = [];
    const cursors = { relationship: 0, result: 0, seq: 0 };
    setRun(undefined);
    setQuery(undefined);
    setResults(undefined);
    setPipeline(undefined);
    setError(undefined);
    setConnection("loading");

    const updateRun = (next: Run | SubdomainRun) => {
      if (!active) return;
      setRun(next);
      if (next.pipeline) setPipeline(next.pipeline);
      setQuery((prior) => (prior ? { ...prior, run: next as Run } : prior));
    };

    const flush = () => {
      flushTimer = undefined;
      if (!active) return;
      if (pendingResults.size) {
        const incoming = [...pendingResults.values()];
        pendingResults.clear();
        setResults((prior) => {
          const map = new Map((prior?.items ?? []).map((row) => [row.id, row]));
          for (const row of incoming) {
            if ((map.get(row.id)?.stream_seq ?? -1) <= row.stream_seq)
              map.set(row.id, row);
          }
          return {
            run_id: id,
            items: [...map.values()].sort((a, b) => b.id - a.id),
            total: Math.max(prior?.total ?? 0, map.size),
            counts: prior?.counts ?? { all: 0, web: 0, wildcard: 0 },
          };
        });
      }
      if (pendingInvestments.length || pendingIcp.length) {
        const investments = pendingInvestments.splice(0);
        const records = pendingIcp.splice(0);
        setQuery((prior) => {
          if (!prior) return prior;
          const nextInvestments = mergeRows(
            prior.investments,
            investments,
            investmentKey,
          );
          return {
            ...prior,
            investments: nextInvestments,
            unknown_holding_percent_count: nextInvestments.filter(
              (item) => item.holding_percent == null,
            ).length,
            icp_records: mergeRows(prior.icp_records, records, icpKey),
          };
        });
      }
    };

    const scheduleFlush = () => {
      flushTimer ??= setTimeout(flush, 80);
    };

    const loadPipeline = async (force = false) => {
      if (!active || pipelineBusy) return;
      if (!force && Date.now() - lastPipelineAt < PIPELINE_REFRESH_MS) return;
      pipelineBusy = true;
      try {
        const next = await getPipeline(
          kind,
          id,
          requestController.signal,
        );
        if (!active) return;
        setPipeline(next);
        lastPipelineAt = Date.now();
      } catch {
        // Pipeline telemetry can lag or be unavailable; keep the last good
        // snapshot and let the next tick try again. SSE data still updates.
      } finally {
        pipelineBusy = false;
      }
    };

    const snapshot = async () => {
      if (kind === "collection") {
        const view = await getQuery(id, requestController.signal);
        if (!active) return;
        setQuery(view);
        updateRun(view.run);
        cursors.relationship = view.relationship_cursor;
        cursors.result = view.result_cursor;
        return { run: view.run };
      }
      const [next, page] = await Promise.all([
        getSubdomainRun(id, requestController.signal),
        getSubdomainResults(id, 20, undefined, 0, "", "all", "", "all", requestController.signal),
      ]);
      if (!active) return;
      updateRun(next);
      setResults(page);
      cursors.seq = Math.max(0, ...page.items.map((row) => row.stream_seq));
      return { run: next };
    };

    const calibrate = async () => {
      if (!active) return;
      source?.close();
      source = undefined;
      if (progressTimer) clearInterval(progressTimer);
      progressTimer = undefined;
      if (flushTimer) clearTimeout(flushTimer);
      flushTimer = undefined;
      flush();
      try {
        const next = await snapshot();
        if (!active) return;
        // The terminal snapshot is authoritative; always replace the frozen
        // pipeline with the final /progress snapshot.
        await loadPipeline(true);
        setError(undefined);
        setConnection("ended");
        return next;
      } catch (error) {
        if (active) {
          setConnection("reconnecting");
          setError(`终态快照尚未校准：${errorText(error)}`);
        }
        return undefined;
      }
    };

    const read = <T,>(event: Event): T | undefined => {
      try {
        return JSON.parse((event as MessageEvent).data) as T;
      } catch {
        setError("实时数据格式异常，正在等待下一条增量");
        return undefined;
      }
    };

    const fetchRun = () =>
      kind === "collection"
        ? getRun(id, requestController.signal)
        : getSubdomainRun(id, requestController.signal);

    const openStream = () => {
      if (!active) return;
      source = new EventSource(
        kind === "collection"
          ? collectionEventUrl(id, cursors.relationship, cursors.result)
          : subdomainEventUrl(id, cursors.seq),
      );
      source.onopen = () => {
        if (!active) return;
        attempts = 0;
        setConnection("live");
        setError(undefined);
      };
      source.addEventListener("delta", (event) => {
        const delta = read<CollectionDelta>(event);
        if (!active || !delta) return;
        setError(undefined);
        cursors.relationship = Math.max(
          cursors.relationship,
          delta.relationship_cursor ?? 0,
        );
        cursors.result = Math.max(cursors.result, delta.result_cursor ?? 0);
        pendingInvestments.push(...(delta.investments ?? []));
        pendingIcp.push(...(delta.icp_records ?? []));
        scheduleFlush();
      });
      source.addEventListener("result", (event) => {
        const row = read<SubdomainResult>(event);
        if (!active || !row) return;
        setError(undefined);
        cursors.seq = Math.max(cursors.seq, row.stream_seq ?? 0);
        const prior = pendingResults.get(row.id);
        if (!prior || prior.stream_seq <= row.stream_seq)
          pendingResults.set(row.id, row);
        scheduleFlush();
      });
      source.addEventListener("progress", (event) => {
        const next = read<Run | SubdomainRun | Pipeline>(event);
        if (!active || !next) return;
        setError(undefined);
        if ("stages" in next) setPipeline(next);
        else {
          updateRun(next);
          void loadPipeline();
        }
      });
      source.addEventListener("done", () => {
        void calibrate();
      });
      source.onerror = async (event) => {
        if (!active || recovering) return;
        // EventSource retries forever on its own. Close first and reconnect
        // with a bounded backoff only for transient failures.
        source?.close();
        source = undefined;
        recovering = true;
        setConnection("reconnecting");
        if (event instanceof MessageEvent) {
          const payload = read<{ detail?: string }>(event);
          if (payload?.detail) setError(payload.detail);
        }
        try {
          const next = await fetchRun();
          updateRun(next);
          if (isTerminal(next.status)) {
            recovering = false;
            await calibrate();
            return;
          }
        } catch (nextError) {
          if (nextError instanceof ApiError && isGoneStatus(nextError.status)) {
            setError("任务不存在或已被删除，已停止实时同步");
            setConnection("ended");
            recovering = false;
            return;
          }
          if (active) setError(errorText(nextError));
        }
        if (attempts >= STREAM_RETRY_LIMIT) {
          if (active) {
            setConnection("reconnecting");
            setError("实时连接多次中断，已停止自动重连；请重试或刷新页面。");
          }
          recovering = false;
          return;
        }
        const delay = streamRetryDelay(attempts);
        attempts += 1;
        reconnectTimer = setTimeout(() => {
          recovering = false;
          openStream();
        }, delay);
      };
    };

    const start = async () => {
      const initial = await snapshot();
      if (!active || !initial) return;
      await loadPipeline(true);
      if (isTerminal(initial.run.status)) {
        setConnection("ended");
        return;
      }
      openStream();
      progressTimer = setInterval(() => {
        if (!document.hidden) void loadPipeline();
      }, PIPELINE_REFRESH_MS);
    };
    void start().catch((error) => {
      if (active) {
        setError(errorText(error));
        setConnection("reconnecting");
      }
    });
    return () => {
      active = false;
      source?.close();
      requestController.abort();
      if (flushTimer) clearTimeout(flushTimer);
      if (progressTimer) clearInterval(progressTimer);
      if (reconnectTimer) clearTimeout(reconnectTimer);
    };
  }, [kind, id, version]);

  return {
    run,
    query,
    results,
    pipeline,
    connection,
    error,
    reload: () => setVersion((value) => value + 1),
  };
}
