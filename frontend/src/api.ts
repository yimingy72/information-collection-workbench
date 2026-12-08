import type {
  CollectionValues,
  HistoryItem,
  HistoryList,
  QueryView,
  IcpCompanies,
  Run,
  RunList,
  ManualProxy,
  ManualProxyTest,
  ManualProxyImport,
  ProxyPoolList,
  ProxyPoolManualResult,
  ProxyPoolNodeTest,
  ProxyPoolProbeResult,
  ProxyPoolSettings,
  ProxyPoolSettingsValues,
  HunterQuery,
  HunterQueryList,
  HunterQueryRun,
  HunterQueryValues,
  HunterBalance,
  SettingsView,
  SubdomainApiValues,
  IcpDomainRun,
  SubdomainOptions,
  SubdomainResult,
  SubdomainResultCounts,
  SubdomainResultView,
  SubdomainResults,
  SubdomainRun,
  SubdomainRunList,
  Overview,
  Pipeline,
  ProxySource,
  ProxySourceRun,
  ProxyInventoryMode,
  ProxyInventoryResult,
  ProxyInventoryStatus,
  SourceCatalog,
  SourceExecution,
  SourceTest,
  SubdomainSource,
} from "./types";

const readError = async (response: Response) => {
  const text = await response.text();
  try {
    const parsed = JSON.parse(text) as {
      detail?: unknown;
      error?: { message?: string };
    };
    if (parsed.error?.message) return parsed.error.message;
    if (typeof parsed.detail === "string") return parsed.detail;
    if (Array.isArray(parsed.detail)) {
      return parsed.detail
        .map((item) =>
          typeof item === "object" && item && "msg" in item
            ? String((item as { msg: string }).msg)
            : "输入不符合要求",
        )
        .join("；");
    }
    if (parsed.detail) return JSON.stringify(parsed.detail);
  } catch {
    // Never render a raw HTML/error body that could contain request inputs.
  }
  return `请求失败（${response.status}），请稍后重试`;
};

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export const api = async <T>(path: string, init?: RequestInit): Promise<T> => {
  // AbortSignal.timeout is not available in older Safari; build the timeout
  // from AbortController and still honour a caller-provided signal.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120000);
  const forwardAbort = () => controller.abort();
  if (init?.signal) {
    if (init.signal.aborted) controller.abort();
    else init.signal.addEventListener("abort", forwardAbort, { once: true });
  }
  try {
    const response = await fetch(path, {
      credentials: "omit",
      cache: "no-store",
      ...init,
      headers: { "Content-Type": "application/json", ...init?.headers },
      signal: controller.signal,
    });
    if (!response.ok)
      throw new ApiError(await readError(response), response.status);
    if (response.status === 204) return undefined as T;
    const body = await response.text();
    return (body ? JSON.parse(body) : undefined) as T;
  } catch (error) {
    if (controller.signal.aborted && !init?.signal?.aborted)
      throw new ApiError("请求超时，请稍后重试", 0);
    throw error;
  } finally {
    clearTimeout(timer);
    init?.signal?.removeEventListener("abort", forwardAbort);
  }
};

export const listHistory = (
  page: number,
  pageSize: number,
  keyword = "",
  status = "",
  kind = "",
  signal?: AbortSignal,
) => {
  const query = new URLSearchParams({
    limit: String(pageSize),
    offset: String((page - 1) * pageSize),
  });
  if (keyword.trim()) query.set("keyword", keyword.trim());
  if (status.trim()) query.set("status", status.trim());
  if (kind.trim()) query.set("kind", kind.trim());
  return api<HistoryList>(`/api/v1/history?${query.toString()}`, { signal });
};

export const deleteHistory = (items: Array<Pick<HistoryItem, "id" | "kind">>) =>
  api<{ deleted: number }>("/api/v1/history/batch-delete", {
    method: "POST",
    body: JSON.stringify({ items }),
  });

export const listRuns = (
  page: number,
  pageSize: number,
  keyword = "",
  status = "",
) => {
  const query = new URLSearchParams({
    limit: String(pageSize),
    offset: String((page - 1) * pageSize),
  });
  if (keyword.trim()) query.set("keyword", keyword.trim());
  if (status.trim()) query.set("status", status.trim());
  return api<RunList>(`/api/v1/collection-runs?${query.toString()}`);
};

export const getRun = (runId: string, signal?: AbortSignal) =>
  api<Run>(`/api/v1/collection-runs/${runId}`, { signal });

export const runQuery = (values: CollectionValues) =>
  api<QueryView>("/api/v1/queries", {
    method: "POST",
    body: JSON.stringify({
      keyword: values.keyword,
      providers: values.providers,
      depth: values.depth,
      holding_percent: values.holding_percent,
      fields: ["invest"],
      include_branches: false,
    }),
  });

export const createCollectionRun = (values: CollectionValues) =>
  api<Run>("/api/v1/collection-runs", {
    method: "POST",
    body: JSON.stringify({
      keyword: values.keyword,
      providers: values.providers,
      depth: values.depth,
      holding_percent: values.holding_percent,
      fields: ["invest"],
      include_branches: false,
    }),
  });

export const cancelCollectionRun = (runId: string) =>
  api<Run>(`/api/v1/collection-runs/${runId}/cancel`, { method: "POST" });

export const collectionEventUrl = (
  runId: string,
  relationshipCursor: number,
  resultCursor: number,
) => {
  const query = new URLSearchParams({
    relationship_cursor: String(relationshipCursor),
    result_cursor: String(resultCursor),
  });
  return `/api/v1/collection-runs/${runId}/events?${query.toString()}`;
};

export const getQuery = (runId: string, signal?: AbortSignal) =>
  api<QueryView>(`/api/v1/queries/${runId}`, { signal });

export const getIcpCompanies = (
  runId: string,
  view: string,
  page: number,
  pageSize: number,
  signal?: AbortSignal,
) =>
  api<IcpCompanies>(
    `/api/v1/collection-runs/${runId}/icp-companies?${new URLSearchParams({
      view,
      limit: String(pageSize),
      offset: String((page - 1) * pageSize),
    })}`,
    { signal },
  );

export const retryIcpCompanies = (runId: string, companyNames?: string[]) =>
  api<Run>(`/api/v1/collection-runs/${runId}/retry-icp`, {
    method: "POST",
    body: JSON.stringify({ company_names: companyNames }),
  });

export const deleteRuns = (ids: string[]) =>
  api<{ deleted: number }>("/api/v1/collection-runs/batch-delete", {
    method: "POST",
    body: JSON.stringify({ ids }),
  });

export const getSettings = (signal?: AbortSignal) =>
  api<SettingsView>("/api/v1/settings", { signal });

export const saveSubdomainApi = (values: SubdomainApiValues) =>
  api<SettingsView>("/api/v1/settings/subdomain-api", {
    method: "PUT",
    body: JSON.stringify(values),
  });

export const createManualProxy = (proxyUrl: string, enabled = true) =>
  api<ManualProxy>("/api/v1/settings/manual-proxies", {
    method: "POST",
    body: JSON.stringify({ proxy_url: proxyUrl, enabled }),
  });

export const updateManualProxy = (
  proxyId: string,
  proxyUrl: string,
  enabled = true,
) =>
  api<ManualProxy>(`/api/v1/settings/manual-proxies/${proxyId}`, {
    method: "PUT",
    body: JSON.stringify({ proxy_url: proxyUrl, enabled }),
  });

export const deleteManualProxy = (proxyId: string) =>
  api<{ deleted: number }>(`/api/v1/settings/manual-proxies/${proxyId}`, {
    method: "DELETE",
  });

export const importManualProxies = (content: string, onlyHealthy = false) =>
  api<ManualProxyImport>("/api/v1/settings/manual-proxies/batch-import", {
    method: "POST",
    body: JSON.stringify({ content, only_healthy: onlyHealthy }),
  });

export const deleteManualProxies = (ids: string[]) =>
  api<{ deleted: number }>("/api/v1/settings/manual-proxies/batch-delete", {
    method: "POST",
    body: JSON.stringify({ ids }),
  });

export const toggleManualProxy = (proxyId: string) =>
  api<ManualProxy>(`/api/v1/settings/manual-proxies/${proxyId}/toggle`, {
    method: "POST",
  });

export const testManualProxy = (proxyId: string) =>
  api<ManualProxyTest>(`/api/v1/settings/manual-proxies/${proxyId}/test`, {
    method: "POST",
  });

export const createSubdomainRun = (values: {
  domains: string[];
  source_run_ids?: string[];
  options: SubdomainOptions;
}) =>
  api<SubdomainRun>("/api/v1/subdomain-runs", {
    method: "POST",
    body: JSON.stringify(values),
  });

export const listSubdomainRuns = (page = 1, pageSize = 20) => {
  const query = new URLSearchParams({
    limit: String(pageSize),
    offset: String((page - 1) * pageSize),
  });
  return api<SubdomainRunList>(`/api/v1/subdomain-runs?${query.toString()}`);
};

export const getSubdomainRun = (runId: string, signal?: AbortSignal) =>
  api<SubdomainRun>(`/api/v1/subdomain-runs/${runId}`, { signal });

export const getSubdomainResults = (
  runId: string,
  limit = 200,
  afterId?: number,
  offset = 0,
  keyword = "",
  view: SubdomainResultView = "all",
  source = "",
  httpAlive = "all",
  signal?: AbortSignal,
) => {
  const query = new URLSearchParams({
    limit: String(limit),
    offset: String(offset),
  });
  if (afterId !== undefined) query.set("after_id", String(afterId));
  if (keyword.trim()) query.set("keyword", keyword.trim());
  if (view !== "all") query.set("view", view);
  if (source) query.set("source", source);
  if (httpAlive !== "all") query.set("http_alive", httpAlive);
  return api<SubdomainResults>(
    `/api/v1/subdomain-runs/${runId}/results?${query.toString()}`,
    { signal },
  );
};

export const getAllSubdomainResults = async (
  runId: string,
  options: { allowPartial?: boolean } = {},
) => {
  const items: SubdomainResult[] = [];
  let cursor = 0;
  let total = 0;
  let counts: SubdomainResultCounts = { all: 0, web: 0, wildcard: 0 };
  while (true) {
    const response = await getSubdomainResults(runId, 2000, cursor);
    total = response.total;
    counts = response.counts;
    if (!response.items.length) break;
    const next = response.items.reduce(
      (value, item) => Math.max(value, item.id),
      cursor,
    );
    if (next <= cursor)
      throw new Error("导出游标未推进，请重新导出以避免结果截断");
    items.push(...response.items);
    cursor = next;
    if (response.items.length < 2000 && items.length >= total) break;
  }
  if (items.length < total && !options.allowPartial)
    throw new Error("导出结果尚未完整，请等待任务结束后重试");
  return { run_id: runId, items, total, counts } satisfies SubdomainResults;
};

export const deleteSubdomainRun = (runId: string) =>
  api<{ deleted: number }>(`/api/v1/subdomain-runs/${runId}`, {
    method: "DELETE",
  });

export const cancelSubdomainRun = (runId: string) =>
  api<SubdomainRun>(`/api/v1/subdomain-runs/${runId}/cancel`, {
    method: "POST",
  });

export const listIcpDomainRuns = (limit = 100, signal?: AbortSignal) =>
  api<{ items: IcpDomainRun[] }>(`/api/v1/icp-domain-runs?limit=${limit}`, {
    signal,
  });

export const subdomainEventUrl = (runId: string, afterSeq = 0) =>
  `/api/v1/subdomain-runs/${runId}/events?after_seq=${afterSeq}`;

export type { SubdomainResult };

export const listProxyPool = (
  params: {
    status?: string;
    source?: string;
    protocol?: string;
    region?: string;
    capability?: string;
    keyword?: string;
    limit?: number;
    offset?: number;
  } = {},
  signal?: AbortSignal,
) => {
  const query = new URLSearchParams();
  if (params.status) query.set("status", params.status);
  if (params.source) query.set("source", params.source);
  for (const key of ["protocol", "region", "capability", "keyword"] as const) {
    if (params[key]) query.set(key, params[key]);
  }
  query.set("limit", String(params.limit ?? 1000));
  query.set("offset", String(params.offset ?? 0));
  return api<ProxyPoolList>(`/api/v1/proxy-pool?${query.toString()}`, { signal });
};

export const addManualProxyPool = (content: string, probe = true, onlyHealthy = false) =>
  api<ProxyPoolManualResult>("/api/v1/proxy-pool/manual", {
    method: "POST",
    body: JSON.stringify({ content, probe, only_healthy: onlyHealthy }),
  });

export const deleteProxyPoolNode = (nodeId: string) =>
  api<{ deleted: number }>(`/api/v1/proxy-pool/${nodeId}`, {
    method: "DELETE",
  });

export const deleteProxyPoolNodes = (ids: string[]) =>
  api<{ deleted: number }>("/api/v1/proxy-pool/batch-delete", {
    method: "POST",
    body: JSON.stringify({ ids }),
  });

export const probeProxyPool = (ids: string[] = [], includeDead = false) =>
  api<ProxyPoolProbeResult>("/api/v1/proxy-pool/probe", {
    method: "POST",
    body: JSON.stringify({ ids, include_dead: includeDead }),
  });

export const probeProxyPoolNode = (nodeId: string) =>
  api<ProxyPoolNodeTest>(`/api/v1/proxy-pool/${nodeId}/probe`, {
    method: "POST",
  });

export const cleanupProxyPool = (days?: number) =>
  api<{ deleted: number }>("/api/v1/proxy-pool/cleanup", {
    method: "POST",
    body: JSON.stringify(days === undefined ? {} : { days }),
  });

export const listHunterQueries = () =>
  api<HunterQueryList>("/api/v1/proxy-pool/queries");

export const createHunterQuery = (values: HunterQueryValues) =>
  api<HunterQuery>("/api/v1/proxy-pool/queries", {
    method: "POST",
    body: JSON.stringify(values),
  });

export const updateHunterQuery = (queryId: string, values: HunterQueryValues) =>
  api<HunterQuery>(`/api/v1/proxy-pool/queries/${queryId}`, {
    method: "PUT",
    body: JSON.stringify(values),
  });

export const deleteHunterQuery = (queryId: string) =>
  api<{ deleted: number }>(`/api/v1/proxy-pool/queries/${queryId}`, {
    method: "DELETE",
  });

export const runHunterQuery = (queryId: string) =>
  api<HunterQueryRun>(`/api/v1/proxy-pool/queries/${queryId}/run`, {
    method: "POST",
  });

export const getHunterBalance = () =>
  api<HunterBalance>("/api/v1/proxy-pool/hunter/balance");

export const getProxyPoolSettings = () =>
  api<ProxyPoolSettings>("/api/v1/proxy-pool/settings");

export const saveProxyPoolSettings = (values: ProxyPoolSettingsValues) =>
  api<ProxyPoolSettings>("/api/v1/proxy-pool/settings", {
    method: "PUT",
    body: JSON.stringify(values),
  });

export const getPipeline = (
  kind: "collection" | "subdomain",
  id: string,
  signal?: AbortSignal,
) => api<Pipeline>(`/api/v1/${kind}-runs/${id}/progress`, { signal });

export const getOverview = async (signal?: AbortSignal): Promise<Overview> => {
  try {
    return await api<Overview>("/api/v1/overview", { signal });
  } catch (error) {
    if (
      !(error instanceof ApiError) ||
      ![404, 405, 501, 503].includes(error.status)
    )
      throw error;
    const [recent, running, queued, settings, pool] = await Promise.all([
      listHistory(1, 6, "", "", "", signal),
      listHistory(1, 100, "", "running", "", signal),
      listHistory(1, 1, "", "queued", "", signal),
      getSettings(signal),
      listProxyPool({ limit: 1 }, signal),
    ]);
    const manual = settings.manual_proxies.filter(
      (node) =>
        node.enabled &&
        ["healthy", "active", "ok"].includes(node.status) &&
        !(node.cooldown_seconds ?? 0),
    ).length;
    const ready =
      settings.proxy_summary?.total_routable ??
      manual + (pool.counts.active ?? 0);
    return {
      schema_version: 1,
      server_time: new Date().toISOString(),
      degraded: true,
      runs: {
        running: running.total,
        queued: queued.total,
        succeeded_today: null,
        partial_today: null,
        failed_today: null,
        total_companies_verified: null,
        total_subdomains_discovered: null,
      },
      proxies: {
        total: pool.total + settings.manual_proxies.length,
        routable: ready,
        ready,
        cooling: settings.manual_proxies.filter(
          (node) => (node.cooldown_seconds ?? 0) > 0,
        ).length,
        probing: pool.counts.probing ?? 0,
        dead: pool.counts.dead ?? 0,
        disabled: settings.manual_proxies.filter((node) => !node.enabled)
          .length,
        cn_ready: settings.proxy_summary?.cn_routable ?? 0,
        global_ready: settings.proxy_summary?.global_routable ?? 0,
      },
      active_runs: running.items.map((run) => ({
        ...run,
        phase: run.summary.phase ?? "",
        progress: run.summary.progress ?? 0,
        total: run.summary.total ?? null,
        elapsed_ms: run.started_at
          ? Date.now() - Date.parse(run.started_at)
          : 0,
        rate_per_min: null,
        started_at: run.started_at ?? null,
      })),
      recent_runs: recent.items,
    };
  }
};

const sourceBase = "/api/v1/settings/subdomain-sources";

export const getSourceCatalog = (signal?: AbortSignal) =>
  api<SourceCatalog>(sourceBase, { signal });

export const saveSource = (
  source: SubdomainSource,
  values: {
    enabled?: boolean;
    proxy_mode?: string;
    credentials?: Record<string, string>;
  },
) =>
  api<SubdomainSource>(`${sourceBase}/${source.id}`, {
    method: "PATCH",
    headers: { "If-Match": `"${source.revision}"` },
    body: JSON.stringify(values),
  });

export const clearSourceCredentials = (source: SubdomainSource) =>
  api<{ source: SubdomainSource; cleared_fields: string[] }>(
    `${sourceBase}/${source.id}/credentials`,
    {
      method: "DELETE",
      headers: { "If-Match": `"${source.revision}"` },
    },
  );

export const testSource = (
  id: string,
  values: {
    mode: "connectivity" | "credentials";
    credentials?: Record<string, string>;
    proxy_mode?: string;
  },
) =>
  api<SourceTest>(`${sourceBase}/${id}/test`, {
    method: "POST",
    body: JSON.stringify({ ...values, allow_quota_consumption: false }),
  });

export const testSourceBatch = (sourceIds: string[]) =>
  api<{ items: SourceTest[]; ok: number; failed: number; skipped: number }>(
    `${sourceBase}/test-batch`,
    {
      method: "POST",
      body: JSON.stringify({ source_ids: sourceIds, mode: "connectivity" }),
    },
  );

export const getSourceExecutions = (id: string, signal?: AbortSignal) =>
  api<{ run_id: string; items: SourceExecution[] }>(
    `/api/v1/subdomain-runs/${id}/sources`,
    { signal },
  );

export const getProxySources = () =>
  api<{ items: ProxySource[]; total: number }>("/api/v1/proxy-sources");

export const updateProxySource = (id: string, enabled: boolean) =>
  api<ProxySource>(`/api/v1/proxy-sources/${id}`, {
    method: "PATCH",
    body: JSON.stringify({ enabled }),
  });

export const refreshProxySources = (id?: string) =>
  api<ProxySourceRun>(
    `/api/v1/proxy-sources/${id ? `${id}/refresh` : "refresh-all"}`,
    { method: "POST" },
  );

export const getProxySourceRun = (id: string) =>
  api<ProxySourceRun>(`/api/v1/proxy-source-runs/${id}`);

export const listProxySourceRuns = () =>
  api<{ items: ProxySourceRun[]; total: number }>("/api/v1/proxy-source-runs?limit=10");

export const getProxyInventoryStatus = () =>
  api<ProxyInventoryStatus>("/api/v1/proxy-pool/inventory");

export const syncProxyInventory = (mode: ProxyInventoryMode) =>
  api<ProxyInventoryResult>("/api/v1/proxy-pool/sync", {
    method: "POST",
    body: JSON.stringify({ mode }),
  });
