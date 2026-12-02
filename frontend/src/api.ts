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
} from './types'

const readError = async (response: Response) => {
  const text = await response.text()
  try {
    const parsed = JSON.parse(text) as { detail?: unknown }
    if (typeof parsed.detail === 'string') return parsed.detail
    if (Array.isArray(parsed.detail)) {
      return parsed.detail.map((item) => typeof item === 'object' && item && 'msg' in item ? String((item as { msg: string }).msg) : JSON.stringify(item)).join('；')
    }
    if (parsed.detail) return JSON.stringify(parsed.detail)
  } catch {
    // Keep the original response body when it is not JSON.
  }
  return text || `请求失败（${response.status}）`
}

export const api = async <T,>(path: string, init?: RequestInit): Promise<T> => {
  const response = await fetch(path, {
    credentials: 'omit',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    ...init,
  })
  if (!response.ok) throw new Error(await readError(response))
  if (response.status === 204) return undefined as T
  const body = await response.text()
  return (body ? JSON.parse(body) : undefined) as T
}

export const listHistory = (
  page: number,
  pageSize: number,
  keyword = '',
  status = '',
  kind = '',
) => {
  const query = new URLSearchParams({
    limit: String(pageSize),
    offset: String((page - 1) * pageSize),
  })
  if (keyword.trim()) query.set('keyword', keyword.trim())
  if (status.trim()) query.set('status', status.trim())
  if (kind.trim()) query.set('kind', kind.trim())
  return api<HistoryList>(`/api/v1/history?${query.toString()}`)
}

export const deleteHistory = (items: Array<Pick<HistoryItem, 'id' | 'kind'>>) =>
  api<{ deleted: number }>('/api/v1/history/batch-delete', {
    method: 'POST',
    body: JSON.stringify({ items }),
  })

export const listRuns = (page: number, pageSize: number, keyword = '', status = '') => {
  const query = new URLSearchParams({
    limit: String(pageSize),
    offset: String((page - 1) * pageSize),
  })
  if (keyword.trim()) query.set('keyword', keyword.trim())
  if (status.trim()) query.set('status', status.trim())
  return api<RunList>(`/api/v1/collection-runs?${query.toString()}`)
}

export const getRun = (runId: string) =>
  api<Run>(`/api/v1/collection-runs/${runId}`)

export const runQuery = (values: CollectionValues) =>
  api<QueryView>('/api/v1/queries', {
    method: 'POST',
    body: JSON.stringify({
      keyword: values.keyword,
      providers: values.providers,
      depth: values.depth,
      holding_percent: values.holding_percent,
      fields: ['invest'],
      include_branches: false,
    }),
  })

export const createCollectionRun = (values: CollectionValues) =>
  api<Run>('/api/v1/collection-runs', {
    method: 'POST',
    body: JSON.stringify({
      keyword: values.keyword,
      providers: values.providers,
      depth: values.depth,
      holding_percent: values.holding_percent,
      fields: ['invest'],
      include_branches: false,
    }),
  })

export const cancelCollectionRun = (runId: string) =>
  api<Run>(`/api/v1/collection-runs/${runId}/cancel`, { method: 'POST' })

export const collectionEventUrl = (
  runId: string,
  relationshipCursor: number,
  resultCursor: number,
) => {
  const query = new URLSearchParams({
    relationship_cursor: String(relationshipCursor),
    result_cursor: String(resultCursor),
  })
  return `/api/v1/collection-runs/${runId}/events?${query.toString()}`
}


export const getQuery = (runId: string) =>
  api<QueryView>(`/api/v1/queries/${runId}`)

export const getIcpCompanies = (runId: string, view: string, page: number, pageSize: number) =>
  api<IcpCompanies>(`/api/v1/collection-runs/${runId}/icp-companies?${new URLSearchParams({
    view, limit: String(pageSize), offset: String((page - 1) * pageSize),
  })}`)

export const retryIcpCompanies = (runId: string, companyNames?: string[]) =>
  api<Run>(`/api/v1/collection-runs/${runId}/retry-icp`, {
    method: 'POST', body: JSON.stringify({ company_names: companyNames }),
  })

export const deleteRuns = (ids: string[]) =>
  api<{ deleted: number }>('/api/v1/collection-runs/batch-delete', {
    method: 'POST',
    body: JSON.stringify({ ids }),
  })


export const getSettings = () => api<SettingsView>('/api/v1/settings')

export const saveSubdomainApi = (values: SubdomainApiValues) =>
  api<SettingsView>('/api/v1/settings/subdomain-api', {
    method: 'PUT',
    body: JSON.stringify(values),
  })

export const createManualProxy = (proxyUrl: string, enabled = true) =>
  api<ManualProxy>('/api/v1/settings/manual-proxies', {
    method: 'POST',
    body: JSON.stringify({ proxy_url: proxyUrl, enabled }),
  })

export const updateManualProxy = (proxyId: string, proxyUrl: string, enabled = true) =>
  api<ManualProxy>(`/api/v1/settings/manual-proxies/${proxyId}`, {
    method: 'PUT',
    body: JSON.stringify({ proxy_url: proxyUrl, enabled }),
  })

export const deleteManualProxy = (proxyId: string) =>
  api<{ deleted: number }>(`/api/v1/settings/manual-proxies/${proxyId}`, { method: 'DELETE' })

export const importManualProxies = (content: string) =>
  api<ManualProxyImport>('/api/v1/settings/manual-proxies/batch-import', {
    method: 'POST', body: JSON.stringify({ content }),
  })

export const deleteManualProxies = (ids: string[]) =>
  api<{ deleted: number }>('/api/v1/settings/manual-proxies/batch-delete', {
    method: 'POST', body: JSON.stringify({ ids }),
  })

export const toggleManualProxy = (proxyId: string) =>
  api<ManualProxy>(`/api/v1/settings/manual-proxies/${proxyId}/toggle`, { method: 'POST' })

export const testManualProxy = (proxyId: string) =>
  api<ManualProxyTest>(`/api/v1/settings/manual-proxies/${proxyId}/test`, { method: 'POST' })


export const createSubdomainRun = (values: {
  domains: string[]
  source_run_ids?: string[]
  options: SubdomainOptions
}) =>
  api<SubdomainRun>('/api/v1/subdomain-runs', {
    method: 'POST',
    body: JSON.stringify(values),
  })

export const listSubdomainRuns = (page = 1, pageSize = 20) => {
  const query = new URLSearchParams({
    limit: String(pageSize),
    offset: String((page - 1) * pageSize),
  })
  return api<SubdomainRunList>(`/api/v1/subdomain-runs?${query.toString()}`)
}

export const getSubdomainRun = (runId: string) =>
  api<SubdomainRun>(`/api/v1/subdomain-runs/${runId}`)

export const getSubdomainResults = (
  runId: string,
  limit = 200,
  afterId?: number,
  offset = 0,
  keyword = '',
  view: SubdomainResultView = 'all',
) => {
  const query = new URLSearchParams({ limit: String(limit), offset: String(offset) })
  if (afterId !== undefined) query.set('after_id', String(afterId))
  if (keyword.trim()) query.set('keyword', keyword.trim())
  if (view !== 'all') query.set('view', view)
  return api<SubdomainResults>(`/api/v1/subdomain-runs/${runId}/results?${query.toString()}`)
}

export const getAllSubdomainResults = async (runId: string) => {
  const items: SubdomainResult[] = []
  let cursor = 0
  let total = 0
  let counts: SubdomainResultCounts = { all: 0, web: 0, wildcard: 0 }
  while (true) {
    const response = await getSubdomainResults(runId, 2000, cursor)
    total = response.total
    counts = response.counts
    if (!response.items.length) break
    items.push(...response.items)
    cursor = response.items.reduce((value, item) => Math.max(value, item.id), cursor)
    if (response.items.length < 2000 && items.length >= total) break
  }
  return { run_id: runId, items, total, counts } satisfies SubdomainResults
}

export const deleteSubdomainRun = (runId: string) =>
  api<{ deleted: number }>(`/api/v1/subdomain-runs/${runId}`, { method: 'DELETE' })

export const cancelSubdomainRun = (runId: string) =>
  api<SubdomainRun>(`/api/v1/subdomain-runs/${runId}/cancel`, { method: 'POST' })

export const listIcpDomainRuns = (limit = 100) =>
  api<{ items: IcpDomainRun[] }>(`/api/v1/icp-domain-runs?limit=${limit}`)

export const subdomainEventUrl = (runId: string, afterSeq = 0) =>
  `/api/v1/subdomain-runs/${runId}/events?after_seq=${afterSeq}`

export type { SubdomainResult }

export const listProxyPool = (params: { status?: string; source?: string; limit?: number; offset?: number } = {}) => {
  const query = new URLSearchParams()
  if (params.status) query.set('status', params.status)
  if (params.source) query.set('source', params.source)
  query.set('limit', String(params.limit ?? 1000))
  query.set('offset', String(params.offset ?? 0))
  return api<ProxyPoolList>(`/api/v1/proxy-pool?${query.toString()}`)
}

export const addManualProxyPool = (content: string, probe = true) =>
  api<ProxyPoolManualResult>('/api/v1/proxy-pool/manual', {
    method: 'POST', body: JSON.stringify({ content, probe }),
  })

export const deleteProxyPoolNode = (nodeId: string) =>
  api<{ deleted: number }>(`/api/v1/proxy-pool/${nodeId}`, { method: 'DELETE' })

export const deleteProxyPoolNodes = (ids: string[]) =>
  api<{ deleted: number }>('/api/v1/proxy-pool/batch-delete', {
    method: 'POST', body: JSON.stringify({ ids }),
  })

export const probeProxyPool = (ids: string[] = [], includeDead = false) =>
  api<ProxyPoolProbeResult>('/api/v1/proxy-pool/probe', {
    method: 'POST', body: JSON.stringify({ ids, include_dead: includeDead }),
  })

export const probeProxyPoolNode = (nodeId: string) =>
  api<ProxyPoolNodeTest>(`/api/v1/proxy-pool/${nodeId}/probe`, { method: 'POST' })

export const cleanupProxyPool = (days?: number) =>
  api<{ deleted: number }>('/api/v1/proxy-pool/cleanup', {
    method: 'POST', body: JSON.stringify(days === undefined ? {} : { days }),
  })

export const listHunterQueries = () => api<HunterQueryList>('/api/v1/proxy-pool/queries')

export const createHunterQuery = (values: HunterQueryValues) =>
  api<HunterQuery>('/api/v1/proxy-pool/queries', {
    method: 'POST', body: JSON.stringify(values),
  })

export const updateHunterQuery = (queryId: string, values: HunterQueryValues) =>
  api<HunterQuery>(`/api/v1/proxy-pool/queries/${queryId}`, {
    method: 'PUT', body: JSON.stringify(values),
  })

export const deleteHunterQuery = (queryId: string) =>
  api<{ deleted: number }>(`/api/v1/proxy-pool/queries/${queryId}`, { method: 'DELETE' })

export const runHunterQuery = (queryId: string) =>
  api<HunterQueryRun>(`/api/v1/proxy-pool/queries/${queryId}/run`, { method: 'POST' })

export const getHunterBalance = () => api<HunterBalance>('/api/v1/proxy-pool/hunter/balance')

export const getProxyPoolSettings = () => api<ProxyPoolSettings>('/api/v1/proxy-pool/settings')

export const saveProxyPoolSettings = (values: ProxyPoolSettingsValues) =>
  api<ProxyPoolSettings>('/api/v1/proxy-pool/settings', {
    method: 'PUT', body: JSON.stringify(values),
  })
