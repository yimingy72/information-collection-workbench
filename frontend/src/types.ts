export type RunStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "partial"
  | "cancelled"
  | string;

export const PROVIDER_OPTIONS = [
  { value: "tianyancha", label: "天眼查" },
] as const;

export type ProviderId = (typeof PROVIDER_OPTIONS)[number]["value"];

export type CollectionValues = {
  keyword: string;
  providers: ProviderId[];
  depth: number;
  holding_percent: number;
};

export type Run = {
  id: string;
  keyword: string;
  provider: string;
  providers: string[];
  depth: number;
  holding_percent: number | string;
  include_branches: boolean;
  fields: string[];
  status: RunStatus;
  attempts: number;
  progress: number;
  total?: number | null;
  icp_cache_hits: number;
  icp_live_queries: number;
  icp_retry_of?: string | null;
  error?: string | null;
  created_at: string;
  started_at?: string | null;
  finished_at?: string | null;
  pipeline?: Pipeline;
};

export type RunList = {
  items: Run[];
  total: number;
};

export type IcpCompany = {
  company_name: string;
  status: "unknown" | "pending" | "running" | "complete" | "incomplete";
  record_count: number;
  reported_total: number | null;
  attempts: number;
  page_requests: number;
  from_cache: boolean;
  reason: string;
  updated_at: string;
};

export type IcpCompanies = {
  items: IcpCompany[];
  total: number;
  counts: {
    all_count: number;
    pending_count: number;
    empty_count: number;
    found_count: number;
    pending_state_count?: number;
    complete_state_count?: number;
    zero_state_count?: number;
    failed_state_count?: number;
    unknown_state_count?: number;
  };
};

export type HistoryKind = "collection" | "subdomain";

export type HistoryItem = {
  id: string;
  kind: HistoryKind;
  title: string;
  status: RunStatus;
  created_at: string;
  started_at?: string | null;
  finished_at?: string | null;
  summary: {
    providers?: string[];
    depth?: number;
    holding_percent?: number | string;
    progress?: number;
    total?: number | null;
    domains?: string[];
    discovered?: number;
    phase?: string;
  };
};

export type HistoryList = {
  items: HistoryItem[];
  total: number;
};

export type InvestmentRow = {
  parent_name: string;
  child_name: string;
  holding_percent?: number | string | null;
  holding_unknown?: boolean;
  depth: number;
  source: string;
};

export type IcpRow = {
  unit_name: string;
  main_licence: string;
  service_licence: string;
  domain: string;
  nature_name: string;
  update_time: string;
  source: string;
};

export type ShareholderRow = {
  name: string;
  company: string;
  holding_percent?: number | null;
  source: string;
};

export type QueryView = {
  run: Run;
  investments: InvestmentRow[];
  shareholders: ShareholderRow[];
  icp_records: IcpRow[];
  source_errors: string[];
  unknown_holding_percent_count?: number;
  relationship_cursor: number;
  result_cursor: number;
};

export type CollectionDelta = {
  relationship_cursor: number;
  result_cursor: number;
  investments: InvestmentRow[];
  icp_records: IcpRow[];
};

export type ManualProxy = {
  id: string;
  scheme: "http" | "https" | "socks5" | "socks5h";
  host: string;
  tyc_ok?: boolean;
  tyc_checked_at?: string | null;
  port: number;
  username: string;
  has_password: boolean;
  egress_ip?: string | null;
  egress_checked_at?: string | null;
  enabled: boolean;
  status: string;
  latency_ms?: number | null;
  failure_count: number;
  cooldown_seconds?: number;
  last_error: string;
  last_tested_at?: string | null;
  created_at: string;
  updated_at: string;
};

export type ManualProxyTest = {
  status: "ok";
  proxy_id: string;
  latency_ms: number;
  target: string;
};

export type ManualProxyImport = {
  added: number;
  duplicates: number;
  invalid: number;
  errors: { line: number; detail: string }[];
  failed?: number;
};

export type SubdomainApiSettings = {
  fofa_email: string;
  has_fofa_key: boolean;
  has_hunter_key: boolean;
  updated_at?: string | null;
};

export type SubdomainApiValues = {
  fofa_email: string;
  fofa_key?: string;
  hunter_key?: string;
};

export type SettingsView = {
  manual_proxies: ManualProxy[];
  proxy_pool: "manual";
  proxy_pool_notice?: string;
  subdomain_api: SubdomainApiSettings;
  proxy_summary?: {
    manual_enabled: number;
    manual_routable: number;
    pool_active: number;
    total_routable: number;
    cn_routable: number;
    global_routable: number;
  };
};

export type SubdomainOptions = {
  passive: boolean;
  brute_force: boolean;
  deep_scan: boolean;
  http_probe: boolean;
  source_selection?: {
    mode: "all_enabled" | "free_only" | "custom";
    source_ids?: string[];
  };
  dictionary?: "small" | "medium" | "large";
  checks?: "dns_only" | "web_metadata";
};

export type SubdomainRun = {
  id: string;
  title?: string;
  domains: string[];
  source_run_ids: string[];
  options: SubdomainOptions;
  status: RunStatus;
  phase: string;
  attempts: number;
  progress: number;
  total?: number | null;
  discovered: number;
  warnings: string[];
  error?: string | null;
  created_at: string;
  started_at?: string | null;
  finished_at?: string | null;
  pipeline?: Pipeline;
  selected_sources?: string[];
  skipped_sources?: Array<{ source_id: string; reason: string }>;
};

export type SubdomainRunList = {
  items: SubdomainRun[];
  total: number;
};

export type SubdomainResult = {
  id: number;
  run_id: string;
  stream_seq: number;
  root_domain: string;
  hostname: string;
  ips: string[];
  canonical_name: string;
  dns_status: string;
  wildcard: boolean;
  http_url: string;
  http_status?: number | null;
  title: string;
  sources: string[];
  discovered_at: string;
  cdn?: { is_cdn: boolean; provider: string | null; confidence: string | null };
  wildcard_reason?: string | null;
};

export type SubdomainResultView = "all" | "web" | "wildcard";

export type SubdomainResultCounts = Record<SubdomainResultView, number>;

export type SubdomainResults = {
  run_id: string;
  items: SubdomainResult[];
  total: number;
  counts: SubdomainResultCounts;
};

export type IcpDomainRun = {
  id: string;
  keyword: string;
  created_at: string;
  domains: string[];
};

export type ProxyPoolNode = {
  id: string;
  url: string;
  scheme: "http" | "https" | "socks4" | "socks5" | "socks5h";
  source: string;
  hunter_query: string;
  status: "active" | "probing" | "dead";
  latency_ms?: number | null;
  success_count: number;
  fail_count: number;
  last_probe_at?: string | null;
  last_ok_at?: string | null;
  last_error: string;
  created_at: string;
  disabled_at?: string | null;
  has_credentials: boolean;
  sources?: string[];
  region?: "cn" | "overseas" | "unknown";
  capabilities?: { global_ok: boolean; icp_ok: boolean; tyc_ok: boolean };
  stage1_ok?: boolean | null;
  tls_ok?: boolean | null;
};

export type ProxyPoolList = {
  items: ProxyPoolNode[];
  total: number;
  counts: Record<string, number>;
};

export type ProxyPoolManualResult = {
  added: number;
  duplicates: number;
  invalid: number;
  errors: { line: number; detail: string }[];
  probing: number;
  failed?: number;
};

export type ProxyPoolProbeItem = {
  id: string;
  status: string;
  latency_ms?: number | null;
  error: string;
  skipped: boolean;
  success: boolean;
};

export type ProxyPoolProbeResult = {
  items: ProxyPoolProbeItem[];
  ok: number;
  failed: number;
  skipped: number;
  limited: boolean;
  message: string;
};

export type ProxyPoolNodeTest = {
  status: "ok";
  node_id: string;
  latency_ms: number;
  target: string;
};

export type HunterQuery = {
  id: string;
  syntax: string;
  label: string;
  page_size: number;
  pages: number;
  enabled: boolean;
  running: boolean;
  last_run_at?: string | null;
  last_hit_count: number;
  last_total: number;
  last_error: string;
  created_at: string;
  updated_at: string;
};

export type HunterQueryValues = {
  syntax: string;
  label: string;
  page_size: number;
  pages: number;
  enabled: boolean;
};

export type HunterQueryList = {
  items: HunterQuery[];
  total: number;
};

export type HunterQueryRun = {
  query: HunterQuery;
  total: number;
  records: number;
  added: number;
  probing: number;
  message: string;
};

export type HunterBalance = {
  configured: boolean;
  rest_free_point?: number | null;
  day_free_point?: number | null;
  rest_equity_point?: number | null;
  masked_key: string;
  egress: string;
};

export type ProxyPoolSettings = {
  hunter_key_masked: string;
  has_hunter_key: boolean;
  fetch_interval_seconds: number;
  probe_interval_seconds: number;
  probe_concurrency: number;
  failure_threshold: number;
  cleanup_days: number;
  last_fetch_at?: string | null;
  last_probe_at?: string | null;
  last_error: string;
  updated_at?: string | null;
};

export type ProxyPoolSettingsValues = {
  hunter_key?: string;
  fetch_interval_seconds: number;
  probe_interval_seconds: number;
  probe_concurrency: number;
  failure_threshold: number;
  cleanup_days: number;
};

export type Stage = {
  id: string;
  label: string;
  status: string;
  unit: string;
  discovered: number;
  completed: number;
  succeeded: number;
  zero: number;
  failed: number;
  queued: number;
  inflight: number;
  total: number | null;
  total_known: boolean;
  rate_per_sec: number | null;
  elapsed_ms: number;
  wait_reason?: string | null;
  retry_at?: string | null;
  source_counts?: Record<string, number>;
};

export type Pipeline = {
  schema_version: number;
  run_id: string;
  run_kind: HistoryKind;
  status: string;
  observed_at: string;
  elapsed_ms: number;
  producer_sealed: boolean;
  stages: Stage[];
  unknown_holding_percent_count?: number;
  completeness: {
    complete: boolean;
    pending_items: number;
    incomplete_items: number;
    details?: {
      id: string;
      label: string;
      unit: string;
      pending_items: number;
      incomplete_items: number;
    }[];
  };
  pool?: {
    routable: number;
    healthy: number;
    cooling: number;
    dead: number;
    active_lanes: number;
  };
};

export type ProxyHealth = {
  total: number;
  routable: number;
  ready: number;
  cooling: number;
  probing: number;
  dead: number;
  disabled: number;
  cn_ready: number;
  global_ready: number;
  global_cooldown_until?: string | null;
  last_probe_at?: string | null;
};

export type Overview = {
  schema_version: number;
  server_time: string;
  degraded?: boolean;
  runs: {
    running: number;
    queued: number;
    succeeded_today: number | null;
    partial_today: number | null;
    failed_today: number | null;
    total_companies_verified: number | null;
    total_subdomains_discovered: number | null;
  };
  proxies: ProxyHealth;
  active_runs: {
    id: string;
    kind: HistoryKind;
    title: string;
    status: string;
    phase: string;
    progress: number;
    total: number | null;
    elapsed_ms: number;
    rate_per_min: number | null;
    started_at: string | null;
  }[];
  recent_runs: HistoryItem[];
};

export type SourceTest = {
  source_id?: string;
  status?: string;
  mode: string;
  ok: boolean;
  latency_ms: number | null;
  checked_at: string;
  persisted?: boolean;
  checks: Record<string, string>;
  quota_consumed?: boolean;
  quota?: {
    remaining: number | null;
    limit: number | null;
    unit: string | null;
    plan: string | null;
    note: string | null;
  };
  error?:
    | { code?: string; message?: string; retry_at?: string }
    | string
    | null;
  hint?: string | null;
  http_status?: number | null;
};

export type SubdomainSource = {
  id: string;
  name: string;
  category: string;
  description: string;
  homepage: string;
  key_url?: string | null;
  availability: string;
  auth_mode: string;
  credential_fields: {
    name: string;
    label: string;
    secret: boolean;
    required: boolean;
    input_type: string;
    help?: string;
  }[];
  credential_status: Record<string, { configured: boolean }>;
  public_values: Record<string, string>;
  configured: boolean;
  missing_fields: string[];
  enabled: boolean;
  eligible: boolean;
  blocked_reason?: string | null;
  network_transport: string;
  proxy_mode: string;
  allowed_proxy_modes: string[];
  timeout_seconds: number;
  max_concurrency: number;
  quota_note?: string;
  last_test?: SourceTest | null;
  revision: number;
  credential_revision: number;
  updated_at?: string | null;
};

export type SourceCatalog = {
  catalog_version: string;
  policy: { dns_mode: string; secret_readback: string };
  groups: { id: string; label: string }[];
  proxy_pools: Record<string, { available_count: number }>;
  items: SubdomainSource[];
};

export type SourceExecution = {
  root_domain: string;
  source_id: string;
  status: string;
  candidate_count: number;
  pages: number;
  requests: number;
  cache_hit: boolean;
  elapsed_ms: number;
  coverage_note?: string;
  error?: string | { message?: string } | null;
};

export type ProxySource = {
  id: string;
  kind: string;
  label: string;
  protocols: string[];
  enabled: boolean;
  tier: string;
  refresh_seconds: number;
  configured: boolean;
  running: boolean;
  last_run_at?: string | null;
  next_due_at?: string | null;
  last_error: string;
  stats?: {
    status?: string;
    raw: number;
    unique: number;
    added: number;
    duplicate: number;
    cooldown_skipped: number;
    stage1_ok: number;
    tls_ok: number;
    global_ok: number;
    cn_ok: number;
    survival_rate: number;
    p50_ms: number | null;
  };
};

export type ProxySourceRun = {
  run_id?: string;
  id?: string;
  status: string;
  phase?: string;
  fetched?: number;
  unique?: number;
  added?: number;
  rejected?: number;
  stage1_done?: number;
  stage1_ok?: number;
  stage2_done?: number;
  tls_ok?: number;
  global_ok?: number;
  cn_ok?: number;
  errors?: number;
  started_at?: string;
  finished_at?: string | null;
  message?: string;
  source_ids?: string[];
  summary?: Omit<Partial<ProxyInventoryResult>, "errors"> & {
    errors?: string[] | number;
  };
};

export type ProxyInventoryMode = "add" | "recheck";

export type ProxyInventoryStatus = {
  enabled: boolean;
  count: number | null;
  message: string;
};

export type ProxyInventoryResult = {
  run_id: string | null;
  status: string;
  mode: ProxyInventoryMode;
  requested: number;
  unique: number;
  duplicate: number;
  existing: number;
  added: number;
  checked: number;
  ok: number;
  failed: number;
  skipped: number;
  missing: number;
  errors: string[];
  message: string;
};
