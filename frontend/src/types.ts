export type RunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'partial' | 'cancelled' | string

export const PROVIDER_OPTIONS = [
  { value: 'tianyancha', label: '天眼查' },
] as const

export type ProviderId = typeof PROVIDER_OPTIONS[number]['value']


export type CollectionValues = {
  keyword: string
  providers: ProviderId[]
  depth: number
  holding_percent: number
}

export type Run = {
  id: string
  keyword: string
  provider: string
  providers: string[]
  depth: number
  holding_percent: number
  include_branches: boolean
  fields: string[]
  status: RunStatus
  attempts: number
  progress: number
  total?: number | null
  icp_cache_hits: number
  icp_live_queries: number
  icp_retry_of?: string | null
  error?: string | null
  created_at: string
  started_at?: string | null
  finished_at?: string | null
}

export type RunList = {
  items: Run[]
  total: number
}

export type IcpCompany = {
  company_name: string
  status: 'unknown' | 'pending' | 'running' | 'complete' | 'incomplete'
  record_count: number
  reported_total: number | null
  attempts: number
  page_requests: number
  from_cache: boolean
  reason: string
  updated_at: string
}

export type IcpCompanies = {
  items: IcpCompany[]
  total: number
  counts: { all_count: number; pending_count: number; empty_count: number; found_count: number }
}

export type HistoryKind = 'collection' | 'subdomain'

export type HistoryItem = {
  id: string
  kind: HistoryKind
  title: string
  status: RunStatus
  created_at: string
  started_at?: string | null
  finished_at?: string | null
  summary: {
    providers?: string[]
    depth?: number
    holding_percent?: number | string
    progress?: number
    total?: number | null
    domains?: string[]
    discovered?: number
    phase?: string
  }
}

export type HistoryList = {
  items: HistoryItem[]
  total: number
}

export type InvestmentRow = {
  parent_name: string
  child_name: string
  holding_percent?: number | null
  depth: number
  source: string
}

export type IcpRow = {
  unit_name: string
  main_licence: string
  service_licence: string
  domain: string
  nature_name: string
  update_time: string
  source: string
}

export type ShareholderRow = {
  name: string
  company: string
  holding_percent?: number | null
  source: string
}

export type QueryView = {
  run: Run
  investments: InvestmentRow[]
  shareholders: ShareholderRow[]
  icp_records: IcpRow[]
  source_errors: string[]
  relationship_cursor: number
  result_cursor: number
}

export type CollectionDelta = {
  relationship_cursor: number
  result_cursor: number
  investments: InvestmentRow[]
  icp_records: IcpRow[]
}


export type ManualProxy = {
  id: string
  scheme: 'http' | 'https' | 'socks5' | 'socks5h'
  host: string
  port: number
  username: string
  has_password: boolean
  egress_ip?: string | null
  egress_checked_at?: string | null
  enabled: boolean
  status: string
  latency_ms?: number | null
  failure_count: number
  cooldown_seconds?: number
  last_error: string
  last_tested_at?: string | null
  created_at: string
  updated_at: string
}

export type ManualProxyTest = {
  status: 'ok'
  proxy_id: string
  latency_ms: number
  target: string
}

export type ManualProxyImport = {
  added: number
  duplicates: number
  invalid: number
  errors: { line: number; detail: string }[]
}

export type SubdomainApiSettings = {
  fofa_email: string
  has_fofa_key: boolean
  has_hunter_key: boolean
  updated_at?: string | null
}

export type SubdomainApiValues = {
  fofa_email: string
  fofa_key?: string
  hunter_key?: string
}

export type SettingsView = {
  manual_proxies: ManualProxy[]
  proxy_pool: 'manual'
  proxy_pool_notice?: string
  subdomain_api: SubdomainApiSettings
}

export type SubdomainOptions = {
  passive: boolean
  brute_force: boolean
  deep_scan: boolean
  http_probe: boolean
}

export type SubdomainRun = {
  id: string
  title?: string
  domains: string[]
  source_run_ids: string[]
  options: SubdomainOptions
  status: RunStatus
  phase: string
  attempts: number
  progress: number
  total?: number | null
  discovered: number
  warnings: string[]
  error?: string | null
  created_at: string
  started_at?: string | null
  finished_at?: string | null
}

export type SubdomainRunList = {
  items: SubdomainRun[]
  total: number
}

export type SubdomainResult = {
  id: number
  run_id: string
  stream_seq: number
  root_domain: string
  hostname: string
  ips: string[]
  canonical_name: string
  dns_status: string
  wildcard: boolean
  http_url: string
  http_status?: number | null
  title: string
  sources: string[]
  discovered_at: string
}

export type SubdomainResultView = 'all' | 'web' | 'wildcard'

export type SubdomainResultCounts = Record<SubdomainResultView, number>

export type SubdomainResults = {
  run_id: string
  items: SubdomainResult[]
  total: number
  counts: SubdomainResultCounts
}

export type IcpDomainRun = {
  id: string
  keyword: string
  created_at: string
  domains: string[]
}

export type ProxyPoolNode = {
  id: string
  url: string
  scheme: 'http' | 'https' | 'socks5' | 'socks5h'
  source: 'hunter' | 'manual'
  hunter_query: string
  status: 'active' | 'probing' | 'dead'
  latency_ms?: number | null
  success_count: number
  fail_count: number
  last_probe_at?: string | null
  last_ok_at?: string | null
  last_error: string
  created_at: string
  disabled_at?: string | null
  has_credentials: boolean
}

export type ProxyPoolList = {
  items: ProxyPoolNode[]
  total: number
  counts: Record<string, number>
}

export type ProxyPoolManualResult = {
  added: number
  duplicates: number
  invalid: number
  errors: { line: number; detail: string }[]
  probing: number
}

export type ProxyPoolProbeItem = {
  id: string
  status: string
  latency_ms?: number | null
  error: string
  skipped: boolean
  success: boolean
}

export type ProxyPoolProbeResult = {
  items: ProxyPoolProbeItem[]
  ok: number
  failed: number
  skipped: number
  limited: boolean
  message: string
}

export type ProxyPoolNodeTest = {
  status: 'ok'
  node_id: string
  latency_ms: number
  target: string
}

export type HunterQuery = {
  id: string
  syntax: string
  label: string
  page_size: number
  pages: number
  enabled: boolean
  running: boolean
  last_run_at?: string | null
  last_hit_count: number
  last_total: number
  last_error: string
  created_at: string
  updated_at: string
}

export type HunterQueryValues = {
  syntax: string
  label: string
  page_size: number
  pages: number
  enabled: boolean
}

export type HunterQueryList = {
  items: HunterQuery[]
  total: number
}

export type HunterQueryRun = {
  query: HunterQuery
  total: number
  records: number
  added: number
  probing: number
  message: string
}

export type HunterBalance = {
  configured: boolean
  rest_free_point?: number | null
  day_free_point?: number | null
  rest_equity_point?: number | null
  masked_key: string
  egress: string
}

export type ProxyPoolSettings = {
  hunter_key_masked: string
  has_hunter_key: boolean
  fetch_interval_seconds: number
  probe_interval_seconds: number
  probe_concurrency: number
  failure_threshold: number
  cleanup_days: number
  last_fetch_at?: string | null
  last_probe_at?: string | null
  last_error: string
  updated_at?: string | null
}

export type ProxyPoolSettingsValues = {
  hunter_key?: string
  fetch_interval_seconds: number
  probe_interval_seconds: number
  probe_concurrency: number
  failure_threshold: number
  cleanup_days: number
}
