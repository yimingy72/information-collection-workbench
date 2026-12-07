import { useEffect, useState } from "react";
import {
  collectionEventUrl,
  getPipeline,
  getQuery,
  getRun,
  getSubdomainResults,
  getSubdomainRun,
  subdomainEventUrl,
} from "../api";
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    let recovering = false;
    const pendingResults = new Map<number, SubdomainResult>();
    const pendingInvestments: InvestmentRow[] = [];
    const pendingIcp: IcpRow[] = [];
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
      timer = undefined;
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
        setQuery((prior) =>
          prior
            ? {
                ...prior,
                investments: mergeRows(
                  prior.investments,
                  investments,
                  investmentKey,
                ),
                icp_records: mergeRows(prior.icp_records, records, icpKey),
              }
            : prior,
        );
      }
    };

    const scheduleFlush = () => {
      timer ??= setTimeout(flush, 80);
    };
    const snapshot = async () => {
      if (kind === "collection") {
        const view = await getQuery(id);
        if (!active) return;
        setQuery(view);
        updateRun(view.run);
        return {
          run: view.run,
          relationship: view.relationship_cursor,
          result: view.result_cursor,
          seq: 0,
        };
      }
      const [next, page] = await Promise.all([
        getSubdomainRun(id),
        getSubdomainResults(id, 20),
      ]);
      if (!active) return;
      updateRun(next);
      setResults(page);
      return {
        run: next,
        relationship: 0,
        result: 0,
        seq: Math.max(0, ...page.items.map((row) => row.stream_seq)),
      };
    };

    const calibrate = async () => {
      if (!active) return;
      source?.close();
      clearTimeout(timer);
      flush();
      try {
        await snapshot();
        if (active) setConnection("ended");
      } catch (error) {
        if (active) {
          setConnection("reconnecting");
          setError(`终态快照尚未校准：${errorText(error)}`);
        }
      }
    };

    const read = <T>(event: Event): T | undefined => {
      try {
        return JSON.parse((event as MessageEvent).data) as T;
      } catch {
        setConnection("reconnecting");
        return undefined;
      }
    };

    const start = async () => {
      const initial = await snapshot();
      if (!active || !initial) return;
      if (!initial.run.pipeline) {
        void getPipeline(kind, id)
          .then((next) => {
            if (active) setPipeline(next);
          })
          .catch(() => undefined);
      }
      if (isTerminal(initial.run.status)) {
        setConnection("ended");
        return;
      }
      source = new EventSource(
        kind === "collection"
          ? collectionEventUrl(id, initial.relationship, initial.result)
          : subdomainEventUrl(id, initial.seq),
      );
      source.onopen = () => {
        if (active) setConnection("live");
      };
      source.addEventListener("delta", (event) => {
        const delta = read<CollectionDelta>(event);
        if (!active || !delta) return;
        pendingInvestments.push(...(delta.investments ?? []));
        pendingIcp.push(...(delta.icp_records ?? []));
        scheduleFlush();
      });
      source.addEventListener("result", (event) => {
        const row = read<SubdomainResult>(event);
        if (!active || !row) return;
        const prior = pendingResults.get(row.id);
        if (!prior || prior.stream_seq <= row.stream_seq)
          pendingResults.set(row.id, row);
        scheduleFlush();
      });
      source.addEventListener("progress", (event) => {
        const next = read<Run | SubdomainRun | Pipeline>(event);
        if (!active || !next) return;
        if ("stages" in next) setPipeline(next);
        else updateRun(next);
      });
      source.addEventListener("done", () => {
        void calibrate();
      });
      source.onerror = async (event) => {
        if (!active || recovering) return;
        const payload =
          event instanceof MessageEvent
            ? read<{ detail?: string }>(event)
            : undefined;
        if (payload?.detail) setError(payload.detail);
        setConnection("reconnecting");
        recovering = true;
        try {
          const next =
            kind === "collection"
              ? await getRun(id)
              : await getSubdomainRun(id);
          updateRun(next);
          if (isTerminal(next.status)) await calibrate();
        } catch (error) {
          if (active) setError(errorText(error));
        } finally {
          recovering = false;
        }
      };
    };
    void start().catch((error) => {
      if (active) setError(errorText(error));
    });
    return () => {
      active = false;
      source?.close();
      clearTimeout(timer);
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
