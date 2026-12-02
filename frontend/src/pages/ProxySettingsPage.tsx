import { useEffect, useState } from 'react'
import {
  ApiOutlined,
  CloudDownloadOutlined,
  DeleteOutlined,
  EditOutlined,
  PlusOutlined,
  ReloadOutlined,
  SaveOutlined,
  ThunderboltOutlined,
  UploadOutlined,
} from '@ant-design/icons'
import {
  Alert,
  App,
  Button,
  Card,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Space,
  Switch,
  Table,
  Tag,
  Typography,
  Upload,
} from 'antd'
import type { TableProps } from 'antd'
import {
  addManualProxyPool,
  cleanupProxyPool,
  createHunterQuery,
  createManualProxy,
  deleteHunterQuery,
  deleteManualProxy,
  deleteManualProxies,
  deleteProxyPoolNode,
  deleteProxyPoolNodes,
  getHunterBalance,
  getProxyPoolSettings,
  getSettings,
  importManualProxies,
  listHunterQueries,
  listProxyPool,
  probeProxyPool,
  probeProxyPoolNode,
  runHunterQuery,
  saveProxyPoolSettings,
  testManualProxy,
  toggleManualProxy,
  updateHunterQuery,
} from '../api'
import { formatDate } from '../formatters'
import type {
  HunterBalance,
  HunterQuery,
  HunterQueryValues,
  ManualProxy,
  ManualProxyImport,
  ProxyPoolList,
  ProxyPoolManualResult,
  ProxyPoolNode,
  ProxyPoolProbeResult,
  ProxyPoolSettings,
  ProxyPoolSettingsValues,
} from '../types'

type ProxyFormValues = { proxy_url: string }
type PoolAddFormValues = { content: string }

// enabled is user intent, status is health. A transient `error` still routes;
// only `dead` is quarantined, and neither ever flips the user's enable switch.
const statusTag = (status: string, enabled: boolean, cooldownSeconds: number) => {
  if (status === 'testing') return <Tag color="processing">检测中</Tag>
  if (!enabled) return <Tag>已停用</Tag>
  if (cooldownSeconds > 0) return <Tag color="warning">冷却 {Math.ceil(cooldownSeconds)} 秒</Tag>
  if (status === 'ok' || status === 'ready') return <Tag color="success">接口连通</Tag>
  if (status === 'error') return <Tag color="error">异常（仍参与选路）</Tag>
  if (status === 'dead') return <Tag color="error">连续失败已隔离</Tag>
  return <Tag color="warning">待检测</Tag>
}

const poolStatusTag = (status: ProxyPoolNode['status']) => {
  if (status === 'active') return <Tag color="success">active</Tag>
  if (status === 'probing') return <Tag color="processing">probing</Tag>
  return <Tag color="error">dead</Tag>
}

const sourceTag = (source: ProxyPoolNode['source']) => (
  source === 'hunter' ? <Tag color="blue">hunter</Tag> : <Tag>manual</Tag>
)

const displayAddress = (proxy: ManualProxy) => {
  const auth = proxy.username ? `${proxy.username}:****@` : ''
  const host = proxy.host.includes(':') ? `[${proxy.host}]` : proxy.host
  return `${proxy.scheme}://${auth}${host}:${proxy.port}`
}

export function ProxySettingsPage({ embedded = false }: { embedded?: boolean }) {
  const { message } = App.useApp()
  const [form] = Form.useForm<ProxyFormValues>()
  const [poolAddForm] = Form.useForm<PoolAddFormValues>()
  const [poolSettingsForm] = Form.useForm<ProxyPoolSettingsValues>()
  const [queryForm] = Form.useForm<HunterQueryValues>()
  const [proxies, setProxies] = useState<ManualProxy[]>([])
  const [poolNotice, setPoolNotice] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [testingId, setTestingId] = useState<string | null>(null)
  const [testingAll, setTestingAll] = useState(false)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [togglingId, setTogglingId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [deletingBatch, setDeletingBatch] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [importContent, setImportContent] = useState('')
  const [importing, setImporting] = useState(false)
  const [importResult, setImportResult] = useState<ManualProxyImport | null>(null)

  const [pool, setPool] = useState<ProxyPoolList>({ items: [], total: 0, counts: {} })
  const [poolLoading, setPoolLoading] = useState(true)
  const [poolSelected, setPoolSelected] = useState<string[]>([])
  const [poolError, setPoolError] = useState<string | null>(null)
  const [poolAdding, setPoolAdding] = useState(false)
  const [poolManualResult, setPoolManualResult] = useState<ProxyPoolManualResult | null>(null)
  const [probingNodeId, setProbingNodeId] = useState<string | null>(null)
  const [probingBatch, setProbingBatch] = useState(false)
  const [deletingPoolId, setDeletingPoolId] = useState<string | null>(null)
  const [deletingPoolBatch, setDeletingPoolBatch] = useState(false)
  const [cleaning, setCleaning] = useState(false)

  const [queries, setQueries] = useState<HunterQuery[]>([])
  const [queriesLoading, setQueriesLoading] = useState(true)
  const [runningQuery, setRunningQuery] = useState<string | null>(null)
  const [queryModalOpen, setQueryModalOpen] = useState(false)
  const [editingQuery, setEditingQuery] = useState<HunterQuery | null>(null)
  const [savingQuery, setSavingQuery] = useState(false)
  const [deletingQueryId, setDeletingQueryId] = useState<string | null>(null)

  const [poolSettings, setPoolSettings] = useState<ProxyPoolSettings | null>(null)
  const [savingPolicy, setSavingPolicy] = useState(false)
  const [balance, setBalance] = useState<HunterBalance | null>(null)
  const [balanceLoading, setBalanceLoading] = useState(false)

  const refresh = async () => {
    setLoading(true)
    try {
      const settings = await getSettings()
      setProxies(settings.manual_proxies ?? [])
      setPoolNotice(settings.proxy_pool_notice ?? '')
      const ids = new Set((settings.manual_proxies ?? []).map((proxy) => proxy.id))
      setSelectedIds((previous) => previous.filter((id) => ids.has(id)))
      setError(null)
    } catch (reason) {
      const detail = reason instanceof Error ? reason.message : '无法读取代理设置'
      setError(detail)
    } finally {
      setLoading(false)
    }
  }

  const refreshPool = async () => {
    setPoolLoading(true)
    try {
      const data = await listProxyPool()
      setPool(data)
      const ids = new Set(data.items.map((node) => node.id))
      setPoolSelected((previous) => previous.filter((id) => ids.has(id)))
      setPoolError(null)
    } catch (reason) {
      setPoolError(reason instanceof Error ? reason.message : '无法读取 Hunter 代理池')
    } finally {
      setPoolLoading(false)
    }
  }

  const refreshQueries = async () => {
    setQueriesLoading(true)
    try {
      const data = await listHunterQueries()
      setQueries(data.items)
    } catch (reason) {
      message.error(reason instanceof Error ? reason.message : '无法读取 Hunter 查询语法')
    } finally {
      setQueriesLoading(false)
    }
  }

  const refreshPolicy = async () => {
    try {
      const data = await getProxyPoolSettings()
      setPoolSettings(data)
      poolSettingsForm.setFieldsValue({
        fetch_interval_seconds: data.fetch_interval_seconds,
        probe_interval_seconds: data.probe_interval_seconds,
        probe_concurrency: data.probe_concurrency,
        failure_threshold: data.failure_threshold,
        cleanup_days: data.cleanup_days,
      })
    } catch (reason) {
      message.error(reason instanceof Error ? reason.message : '无法读取代理池策略')
    }
  }

  const loadBalance = async () => {
    setBalanceLoading(true)
    try {
      setBalance(await getHunterBalance())
    } catch (reason) {
      message.error(reason instanceof Error ? reason.message : '无法读取 Hunter 余额')
    } finally {
      setBalanceLoading(false)
    }
  }

  useEffect(() => {
    void refresh()
    void refreshPool()
    void refreshQueries()
    void refreshPolicy()
  }, [])

  useEffect(() => {
    if (!pool.items.some((node) => node.status === 'probing')) return
    const timer = window.setInterval(() => { void refreshPool() }, 4000)
    return () => window.clearInterval(timer)
  }, [pool])

  useEffect(() => {
    if (!poolSettings?.has_hunter_key) return
    let cancelled = false
    void getHunterBalance()
      .then((data) => { if (!cancelled) setBalance(data) })
      .catch(() => { /* balance is optional; the manual button reports errors */ })
    return () => { cancelled = true }
  }, [poolSettings?.has_hunter_key, poolSettings?.hunter_key_masked])

  const addProxy = async (values: ProxyFormValues) => {
    setSaving(true)
    try {
      await createManualProxy(values.proxy_url, true)
      form.resetFields()
      await refresh()
      message.success('代理已添加，请点击检测确认可用')
    } catch (reason) {
      message.error(reason instanceof Error ? reason.message : '添加代理失败')
    } finally {
      setSaving(false)
    }
  }

  const testProxy = async (proxy: ManualProxy) => {
    setTestingId(proxy.id)
    try {
      const result = await testManualProxy(proxy.id)
      await refresh()
      message.success(`工信部接口连通，检测延迟 ${result.latency_ms} ms`)
    } catch (reason) {
      await refresh()
      message.error(reason instanceof Error ? reason.message : '代理检测失败')
    } finally {
      setTestingId(null)
    }
  }

  const testAll = async () => {
    setTestingAll(true)
    let next = 0
    let passed = 0
    let stopped = false
    const check = async () => {
      while (!stopped && next < proxies.length) {
        const proxy = proxies[next++]
        try {
          await testManualProxy(proxy.id)
          passed += 1
        } catch (reason) {
          if (reason instanceof Error && /429|共享冷却|接口限流/.test(reason.message)) stopped = true
        }
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(4, proxies.length) }, check))
      await refresh()
      message.info(`${stopped ? '检测因工信部限流暂停' : '检测完成'}：${passed} / ${proxies.length} 个入口连通`)
    } finally {
      setTestingAll(false)
    }
  }

  const toggleProxy = async (proxy: ManualProxy) => {
    setTogglingId(proxy.id)
    try {
      await toggleManualProxy(proxy.id)
      await refresh()
      message.success(proxy.enabled ? '代理已停用' : '代理已启用')
    } catch (reason) {
      message.error(reason instanceof Error ? reason.message : '切换代理状态失败')
    } finally {
      setTogglingId(null)
    }
  }

  const removeProxy = async (proxy: ManualProxy) => {
    setDeletingId(proxy.id)
    try {
      await deleteManualProxy(proxy.id)
      await refresh()
      message.success('代理已删除')
    } catch (reason) {
      message.error(reason instanceof Error ? reason.message : '删除代理失败')
    } finally {
      setDeletingId(null)
    }
  }

  const removeSelected = async () => {
    setDeletingBatch(true)
    try {
      const result = await deleteManualProxies(selectedIds)
      setSelectedIds([])
      await refresh()
      message.success(`已删除 ${result.deleted} 个代理`)
    } catch (reason) {
      message.error(reason instanceof Error ? reason.message : '批量删除失败')
    } finally {
      setDeletingBatch(false)
    }
  }

  const importBatch = async () => {
    if (!importContent.trim()) return
    setImporting(true)
    try {
      const result = await importManualProxies(importContent)
      setImportResult(result)
      await refresh()
      if (!result.invalid) {
        setImportOpen(false)
        setImportContent('')
        message.success(`新增 ${result.added} 个，跳过重复 ${result.duplicates} 个；新增代理需检测后使用`)
      }
    } catch (reason) {
      message.error(reason instanceof Error ? reason.message : '批量导入失败')
    } finally {
      setImporting(false)
    }
  }

  const addPoolProxies = async () => {
    const values = await poolAddForm.validateFields()
    setPoolAdding(true)
    try {
      const result = await addManualProxyPool(values.content, true)
      setPoolManualResult(result)
      poolAddForm.resetFields()
      await refreshPool()
      message.success(`新增 ${result.added} 个，重复 ${result.duplicates} 个；正在后台检测`)
    } catch (reason) {
      message.error(reason instanceof Error ? reason.message : '添加代理池节点失败')
    } finally {
      setPoolAdding(false)
    }
  }

  const probeNode = async (node: ProxyPoolNode) => {
    setProbingNodeId(node.id)
    try {
      const result = await probeProxyPoolNode(node.id)
      await refreshPool()
      message.success(`代理连通，检测延迟 ${result.latency_ms} ms`)
    } catch (reason) {
      await refreshPool()
      message.error(reason instanceof Error ? reason.message : '代理检测失败')
    } finally {
      setProbingNodeId(null)
    }
  }

  const probeSelected = async () => {
    if (!poolSelected.length) return
    setProbingBatch(true)
    try {
      const result = await probeProxyPool(poolSelected)
      await refreshPool()
      const text = `检测完成：${result.ok} 成功，${result.failed} 失败，${result.skipped} 跳过`
      if (result.limited) message.warning(`${text}（${result.message}）`)
      else message.success(text)
    } catch (reason) {
      message.error(reason instanceof Error ? reason.message : '批量检测失败')
    } finally {
      setProbingBatch(false)
    }
  }

  const probeAll = async () => {
    setProbingBatch(true)
    try {
      const result = await probeProxyPool()
      await refreshPool()
      const text = `检测完成：${result.ok} 成功，${result.failed} 失败，${result.skipped} 跳过`
      if (result.limited) message.warning(`${text}（${result.message}）`)
      else message.success(text)
    } catch (reason) {
      message.error(reason instanceof Error ? reason.message : '批量检测失败')
    } finally {
      setProbingBatch(false)
    }
  }

  const removePoolNode = async (node: ProxyPoolNode) => {
    setDeletingPoolId(node.id)
    try {
      await deleteProxyPoolNode(node.id)
      await refreshPool()
      message.success('代理已删除')
    } catch (reason) {
      message.error(reason instanceof Error ? reason.message : '删除代理失败')
    } finally {
      setDeletingPoolId(null)
    }
  }

  const removePoolSelected = async () => {
    setDeletingPoolBatch(true)
    try {
      const result = await deleteProxyPoolNodes(poolSelected)
      setPoolSelected([])
      await refreshPool()
      message.success(`已删除 ${result.deleted} 个代理`)
    } catch (reason) {
      message.error(reason instanceof Error ? reason.message : '批量删除失败')
    } finally {
      setDeletingPoolBatch(false)
    }
  }

  const cleanupDead = async () => {
    setCleaning(true)
    try {
      const result = await cleanupProxyPool()
      await refreshPool()
      message.success(`已清理 ${result.deleted} 个过期 dead 代理`)
    } catch (reason) {
      message.error(reason instanceof Error ? reason.message : '清理失败')
    } finally {
      setCleaning(false)
    }
  }

  const savePolicy = async () => {
    const values = await poolSettingsForm.validateFields()
    setSavingPolicy(true)
    try {
      const payload: ProxyPoolSettingsValues = {
        fetch_interval_seconds: Number(values.fetch_interval_seconds),
        probe_interval_seconds: Number(values.probe_interval_seconds),
        probe_concurrency: Number(values.probe_concurrency),
        failure_threshold: Number(values.failure_threshold),
        cleanup_days: Number(values.cleanup_days),
      }
      const hunterKey = (values.hunter_key || '').trim()
      if (hunterKey) payload.hunter_key = hunterKey
      const updated = await saveProxyPoolSettings(payload)
      setPoolSettings(updated)
      poolSettingsForm.setFieldValue('hunter_key', undefined)
      message.success('代理池策略已保存')
      if (hunterKey) void loadBalance()
    } catch (reason) {
      message.error(reason instanceof Error ? reason.message : '保存代理池策略失败')
    } finally {
      setSavingPolicy(false)
    }
  }

  const clearHunterKey = async () => {
    if (!poolSettings) return
    setSavingPolicy(true)
    try {
      const updated = await saveProxyPoolSettings({
        hunter_key: '',
        fetch_interval_seconds: poolSettings.fetch_interval_seconds,
        probe_interval_seconds: poolSettings.probe_interval_seconds,
        probe_concurrency: poolSettings.probe_concurrency,
        failure_threshold: poolSettings.failure_threshold,
        cleanup_days: poolSettings.cleanup_days,
      })
      setPoolSettings(updated)
      setBalance(null)
      message.success('Hunter API Key 已清空')
    } catch (reason) {
      message.error(reason instanceof Error ? reason.message : '清空 Hunter Key 失败')
    } finally {
      setSavingPolicy(false)
    }
  }

  const openNewQuery = () => {
    setEditingQuery(null)
    queryForm.setFieldsValue({ syntax: '', label: '', page_size: 10, pages: 1, enabled: true })
    setQueryModalOpen(true)
  }

  const openEditQuery = (query: HunterQuery) => {
    setEditingQuery(query)
    queryForm.setFieldsValue({
      syntax: query.syntax,
      label: query.label,
      page_size: query.page_size,
      pages: query.pages,
      enabled: query.enabled,
    })
    setQueryModalOpen(true)
  }

  const saveQuery = async () => {
    const values = await queryForm.validateFields()
    setSavingQuery(true)
    try {
      if (editingQuery) {
        await updateHunterQuery(editingQuery.id, values)
        message.success('Hunter 语法已更新')
      } else {
        await createHunterQuery(values)
        message.success('Hunter 语法已新增')
      }
      setQueryModalOpen(false)
      await refreshQueries()
    } catch (reason) {
      message.error(reason instanceof Error ? reason.message : '保存 Hunter 语法失败')
    } finally {
      setSavingQuery(false)
    }
  }

  const toggleQuery = async (query: HunterQuery, enabled: boolean) => {
    try {
      await updateHunterQuery(query.id, {
        syntax: query.syntax,
        label: query.label,
        page_size: query.page_size,
        pages: query.pages,
        enabled,
      })
      await refreshQueries()
    } catch (reason) {
      message.error(reason instanceof Error ? reason.message : '切换语法状态失败')
    }
  }

  const removeQuery = async (query: HunterQuery) => {
    setDeletingQueryId(query.id)
    try {
      await deleteHunterQuery(query.id)
      await refreshQueries()
      message.success('Hunter 语法已删除')
    } catch (reason) {
      message.error(reason instanceof Error ? reason.message : '删除 Hunter 语法失败')
    } finally {
      setDeletingQueryId(null)
    }
  }

  const runQuery = async (query: HunterQuery) => {
    setRunningQuery(query.id)
    try {
      const result = await runHunterQuery(query.id)
      message.success(result.message)
      await Promise.all([refreshQueries(), refreshPool()])
    } catch (reason) {
      await refreshQueries()
      message.error(reason instanceof Error ? reason.message : '拉取 Hunter 语法失败')
    } finally {
      setRunningQuery(null)
    }
  }

  const columns: TableProps<ManualProxy>['columns'] = [
    {
      title: '代理地址',
      key: 'address',
      width: 320,
      ellipsis: true,
      render: (_: unknown, proxy) => <Typography.Text code title={displayAddress(proxy)}>{displayAddress(proxy)}</Typography.Text>,
    },
    {
      title: '状态',
      key: 'status',
      width: 92,
      render: (_: unknown, proxy) => statusTag(proxy.status, proxy.enabled, proxy.cooldown_seconds ?? 0),
    },
    {
      title: '延迟',
      dataIndex: 'latency_ms',
      width: 90,
      render: (value: number | null | undefined) => value == null ? '-' : `${value} ms`,
    },
    {
      title: '失败次数',
      dataIndex: 'failure_count',
      width: 86,
    },
    {
      title: '最近检测',
      dataIndex: 'last_tested_at',
      width: 168,
      render: (value: string | null | undefined) => value ? formatDate(value) : '未检测',
    },
    {
      title: '错误信息',
      dataIndex: 'last_error',
      width: 240,
      ellipsis: true,
      render: (value: string) => value || '-',
    },
    {
      title: '启用',
      key: 'enabled',
      width: 70,
      render: (_: unknown, proxy) => (
        <Button
          type="link"
          size="small"
          loading={togglingId === proxy.id}
          disabled={proxy.status === 'testing' || testingAll}
          onClick={() => void toggleProxy(proxy)}
        >
          {proxy.enabled ? '停用' : '启用'}
        </Button>
      ),
    },
    {
      title: '操作',
      key: 'actions',
      width: 160,
      render: (_: unknown, proxy) => (
        <Space size={4}>
          <Button
            type="link"
            size="small"
            icon={<ApiOutlined />}
            loading={testingId === proxy.id}
            disabled={testingAll}
            onClick={() => void testProxy(proxy)}
          >
            检测
          </Button>
          <Popconfirm
            title="删除这个代理？"
            description="删除后不会再用于代理轮换。"
            okText="删除"
            cancelText="取消"
            onConfirm={() => void removeProxy(proxy)}
          >
            <Button type="link" danger size="small" icon={<DeleteOutlined />} loading={deletingId === proxy.id} disabled={testingAll}>
              删除
            </Button>
          </Popconfirm>
        </Space>
      ),
    },
  ]

  const poolColumns: TableProps<ProxyPoolNode>['columns'] = [
    {
      title: '代理地址',
      key: 'url',
      width: 260,
      ellipsis: true,
      render: (_: unknown, node) => <Typography.Text code title={node.url}>{node.url}</Typography.Text>,
    },
    {
      title: '状态',
      key: 'status',
      width: 92,
      render: (_: unknown, node) => poolStatusTag(node.status),
    },
    {
      title: '来源',
      key: 'source',
      width: 90,
      render: (_: unknown, node) => sourceTag(node.source),
    },
    {
      title: '延迟',
      dataIndex: 'latency_ms',
      width: 84,
      render: (value: number | null | undefined) => value == null ? '-' : `${value} ms`,
    },
    {
      title: '成功 / 失败',
      key: 'counts',
      width: 110,
      render: (_: unknown, node) => `${node.success_count} / ${node.fail_count}`,
    },
    {
      title: '最后检测',
      dataIndex: 'last_probe_at',
      width: 168,
      render: (value: string | null | undefined) => value ? formatDate(value) : '未检测',
    },
    {
      title: '错误信息',
      dataIndex: 'last_error',
      width: 220,
      ellipsis: true,
      render: (value: string) => value || '-',
    },
    {
      title: '操作',
      key: 'actions',
      width: 140,
      render: (_: unknown, node) => (
        <Space size={4}>
          <Button
            type="link"
            size="small"
            icon={<ThunderboltOutlined />}
            loading={probingNodeId === node.id}
            disabled={probingBatch}
            onClick={() => void probeNode(node)}
          >
            测延迟
          </Button>
          <Popconfirm
            title="删除这个代理？"
            okText="删除"
            cancelText="取消"
            onConfirm={() => void removePoolNode(node)}
          >
            <Button type="link" danger size="small" icon={<DeleteOutlined />} loading={deletingPoolId === node.id}>
              删除
            </Button>
          </Popconfirm>
        </Space>
      ),
    },
  ]

  const queryColumns: TableProps<HunterQuery>['columns'] = [
    {
      title: '名称',
      dataIndex: 'label',
      width: 150,
      ellipsis: true,
      render: (value: string, query) => value || query.syntax.slice(0, 40),
    },
    {
      title: 'Hunter 语法',
      dataIndex: 'syntax',
      width: 420,
      ellipsis: true,
      render: (value: string) => <Typography.Text code title={value}>{value}</Typography.Text>,
    },
    {
      title: '页数 / 每页',
      key: 'paging',
      width: 120,
      render: (_: unknown, query) => `${query.pages} / ${query.page_size}`,
    },
    {
      title: '启用',
      key: 'enabled',
      width: 72,
      render: (_: unknown, query) => (
        <Switch size="small" checked={query.enabled} onChange={(checked) => void toggleQuery(query, checked)} />
      ),
    },
    {
      title: '最近拉取',
      dataIndex: 'last_run_at',
      width: 168,
      render: (value: string | null | undefined) => value ? formatDate(value) : '未拉取',
    },
    {
      title: '命中 / total',
      key: 'hits',
      width: 110,
      render: (_: unknown, query) => `${query.last_hit_count} / ${query.last_total || '-'}`,
    },
    {
      title: '错误',
      dataIndex: 'last_error',
      width: 200,
      ellipsis: true,
      render: (value: string) => value || '-',
    },
    {
      title: '操作',
      key: 'actions',
      width: 190,
      render: (_: unknown, query) => (
        <Space size={4}>
          <Button
            type="link"
            size="small"
            icon={<CloudDownloadOutlined />}
            loading={runningQuery === query.id}
            disabled={query.running || runningQuery !== null}
            onClick={() => void runQuery(query)}
          >
            立即拉取
          </Button>
          <Button type="link" size="small" icon={<EditOutlined />} onClick={() => openEditQuery(query)}>
            编辑
          </Button>
          <Popconfirm
            title="删除这条 Hunter 语法？"
            okText="删除"
            cancelText="取消"
            onConfirm={() => void removeQuery(query)}
          >
            <Button type="link" danger size="small" icon={<DeleteOutlined />} loading={deletingQueryId === query.id}>
              删除
            </Button>
          </Popconfirm>
        </Space>
      ),
    },
  ]

  return (
    <div className={embedded ? 'proxy-settings-page' : 'page proxy-settings-page'}>
      <Card
        size="small"
        title={(
          <Space>
            <ApiOutlined />
            <span>手动代理入口（查询用）</span>
            <Tag color="success">{proxies.filter((proxy) => proxy.enabled && (proxy.status === 'ok' || proxy.status === 'ready')).length} 个连通</Tag>
          </Space>
        )}
        extra={(
          <Space wrap>
            <Button size="small" icon={<UploadOutlined />} disabled={testingAll || importing} onClick={() => { setImportResult(null); setImportOpen(true) }}>批量导入</Button>
            <Popconfirm title={`删除所选 ${selectedIds.length} 个代理？`} description="删除后将不再用于查询。" okText="删除" cancelText="取消" onConfirm={() => void removeSelected()}>
              <Button size="small" danger icon={<DeleteOutlined />} loading={deletingBatch} disabled={!selectedIds.length || testingAll || !!testingId}>批量删除{selectedIds.length ? ` (${selectedIds.length})` : ''}</Button>
            </Popconfirm>
            <Button size="small" icon={<ApiOutlined />} loading={testingAll} disabled={!proxies.length || !!testingId} onClick={() => void testAll()}>检测全部</Button>
            <Button size="small" icon={<ReloadOutlined />} onClick={() => void refresh()} loading={loading}>刷新</Button>
          </Space>
        )}
      >
        <Form
          form={form}
          layout="horizontal"
          size="small"
          className="manual-proxy-form"
          onFinish={(values) => void addProxy(values)}
        >
          <Form.Item
            label="代理地址"
            className="manual-proxy-input"
          >
            <Space.Compact className="manual-proxy-compact">
              <Form.Item name="proxy_url" noStyle rules={[{ required: true, message: '请输入代理地址' }]}>
                <Input.Password placeholder="http:// 或 socks5://用户名:密码@主机:端口" autoComplete="new-password" allowClear />
              </Form.Item>
              <Button type="primary" htmlType="submit" icon={<PlusOutlined />} loading={saving}>添加代理</Button>
            </Space.Compact>
          </Form.Item>
        </Form>
        <Typography.Paragraph type="secondary">
          检测仅验证备案官网连通，不探测出口 IP。各入口应使用独立出口；同一入口跨任务、跨进程共享限流，不同入口并行，429 全局冷却。
        </Typography.Paragraph>
        {error && <Alert type="error" showIcon title={error} className="proxy-settings-error" />}
        {poolNotice && <Alert type="warning" showIcon title={poolNotice} className="proxy-settings-error" />}
        <Table
          className="manual-proxy-table"
          rowKey="id"
          rowSelection={{
            selectedRowKeys: selectedIds,
            onChange: (keys) => setSelectedIds(keys.map(String)),
            getCheckboxProps: (proxy) => ({ disabled: testingAll || deletingBatch || proxy.status === 'testing' }),
          }}
          size="small"
          loading={loading}
          pagination={false}
          scroll={{ x: 1260 }}
          dataSource={proxies}
          columns={columns}
          locale={{ emptyText: '暂无手动代理' }}
        />
      </Card>

      <Card
        size="small"
        className="proxy-pool-card"
        title={(
          <Space wrap>
            <ThunderboltOutlined />
            <span>Hunter 代理池</span>
            <Tag color="success">{pool.counts.active ?? 0} active</Tag>
            <Tag color="processing">{pool.counts.probing ?? 0} probing</Tag>
            <Tag color="error">{pool.counts.dead ?? 0} dead</Tag>
          </Space>
        )}
        extra={(
          <Space wrap>
            <Button size="small" icon={<ReloadOutlined />} onClick={() => void refreshPool()} loading={poolLoading}>刷新</Button>
            <Button size="small" icon={<ThunderboltOutlined />} loading={probingBatch} disabled={!poolSelected.length} onClick={() => void probeSelected()}>检测所选</Button>
            <Button size="small" icon={<ApiOutlined />} loading={probingBatch} disabled={!pool.items.length} onClick={() => void probeAll()}>检测全部</Button>
            <Popconfirm title={`删除所选 ${poolSelected.length} 个代理？`} okText="删除" cancelText="取消" onConfirm={() => void removePoolSelected()}>
              <Button size="small" danger icon={<DeleteOutlined />} loading={deletingPoolBatch} disabled={!poolSelected.length}>批量删除</Button>
            </Popconfirm>
            <Popconfirm title="清理过期 dead 代理？" description={`按当前策略删除超过 ${poolSettings?.cleanup_days ?? 7} 天的 dead 代理。`} okText="清理" cancelText="取消" onConfirm={() => void cleanupDead()}>
              <Button size="small" icon={<DeleteOutlined />} loading={cleaning}>清理 dead</Button>
            </Popconfirm>
          </Space>
        )}
      >
        <Form
          form={poolAddForm}
          layout="vertical"
          size="small"
          className="manual-proxy-form"
          onFinish={() => void addPoolProxies()}
        >
          <Form.Item
            name="content"
            label="手动添加（一行一个，支持 http / socks5 / socks5h）"
            rules={[{ required: true, message: '请输入至少一个代理地址' }]}
          >
            <Input.TextArea rows={3} placeholder={'socks5://1.2.3.4:1080\nhttp://5.6.7.8:8080'} />
          </Form.Item>
          <Space>
            <Button type="primary" size="small" htmlType="submit" icon={<PlusOutlined />} loading={poolAdding}>添加并检测</Button>
            {poolManualResult && (
              <Typography.Text type="secondary">
                新增 {poolManualResult.added}，重复 {poolManualResult.duplicates}，无效 {poolManualResult.invalid}
              </Typography.Text>
            )}
          </Space>
        </Form>
        {poolManualResult && poolManualResult.errors.length > 0 && (
          <Alert
            type="warning"
            showIcon
            title={`有 ${poolManualResult.invalid} 行无法解析`}
            description={poolManualResult.errors.slice(0, 10).map((item) => (
              <div key={item.line}>第 {item.line} 行：{item.detail}</div>
            ))}
            className="proxy-settings-error"
          />
        )}
        {poolError && <Alert type="error" showIcon title={poolError} className="proxy-settings-error" />}
        <Table
          rowKey="id"
          rowSelection={{
            selectedRowKeys: poolSelected,
            onChange: (keys) => setPoolSelected(keys.map(String)),
            getCheckboxProps: () => ({ disabled: probingBatch || deletingPoolBatch }),
          }}
          size="small"
          loading={poolLoading}
          pagination={false}
          scroll={{ x: 1300 }}
          dataSource={pool.items}
          columns={poolColumns}
          locale={{ emptyText: '暂无代理，可从 Hunter 语法拉取或手动添加' }}
        />
      </Card>

      <Card
        size="small"
        className="proxy-pool-card"
        title={(
          <Space>
            <ApiOutlined />
            <span>Hunter 配置与自动策略</span>
            {poolSettings?.has_hunter_key && <Tag color="success">Key {poolSettings.hunter_key_masked}</Tag>}
          </Space>
        )}
        extra={(
          <Space wrap>
            {poolSettings?.has_hunter_key && (
              <Popconfirm title="清空 Hunter API Key？" okText="清空" cancelText="取消" onConfirm={() => void clearHunterKey()}>
                <Button size="small" danger disabled={savingPolicy}>清空 Key</Button>
              </Popconfirm>
            )}
            <Button size="small" onClick={() => void loadBalance()} loading={balanceLoading}>查询余额</Button>
            <Button size="small" type="primary" icon={<SaveOutlined />} loading={savingPolicy} onClick={() => void savePolicy()}>保存策略</Button>
          </Space>
        )}
      >
        <Form form={poolSettingsForm} size="small" layout="vertical" className="subdomain-api-form">
          <div className="settings-form-grid">
            <Form.Item name="hunter_key" label="Hunter API Key">
              <Input.Password
                autoComplete="new-password"
                placeholder={poolSettings?.has_hunter_key ? `已保存 ${poolSettings.hunter_key_masked}，留空不修改` : 'hunter.qianxin.com API Key'}
              />
            </Form.Item>
            <Form.Item name="fetch_interval_seconds" label="拉取间隔（秒，最小 3600）" rules={[{ required: true }]}>
              <InputNumber min={3600} max={7 * 86400} step={3600} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item name="probe_interval_seconds" label="检测间隔（秒，最小 300）" rules={[{ required: true }]}>
              <InputNumber min={300} max={30 * 86400} step={300} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item name="probe_concurrency" label="探测并发（1~20）" rules={[{ required: true }]}>
              <InputNumber min={1} max={20} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item name="failure_threshold" label="连续失败阈值" rules={[{ required: true }]}>
              <InputNumber min={1} max={20} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item name="cleanup_days" label="dead 自动清理天数" rules={[{ required: true }]}>
              <InputNumber min={1} max={365} style={{ width: '100%' }} />
            </Form.Item>
          </div>
        </Form>
        <Space wrap size={12}>
          <Typography.Text type="secondary">最近拉取：{formatDate(poolSettings?.last_fetch_at)}</Typography.Text>
          <Typography.Text type="secondary">最近检测：{formatDate(poolSettings?.last_probe_at)}</Typography.Text>
          {balance && (
            <Space wrap>
              {!balance.configured ? (
                <Tag>未配置 Key</Tag>
              ) : (
                <>
                  <Tag color="blue">免费剩余 {balance.rest_free_point ?? '-'}</Tag>
                  <Tag>每日免费 {balance.day_free_point ?? '-'}</Tag>
                  <Tag color={balance.rest_equity_point ? 'warning' : 'default'}>权益 {balance.rest_equity_point ?? '-'}</Tag>
                  <Tag>{balance.masked_key}</Tag>
                </>
              )}
            </Space>
          )}
        </Space>
        <Typography.Paragraph type="secondary" className="proxy-settings-note" style={{ marginTop: 8, marginBottom: 0 }}>
          拉取默认每天一次，先解析 Hunter 返回的 ip:port，再逐个探测工信部首页；只有探测通过的才会进入 active 并被查询使用。
          Hunter 请求不带时间范围，优先使用每日免费积分；遇到 40204 会提示权益积分不足。检测遇到 ICP 429 会遵守共享冷却。
        </Typography.Paragraph>
        {poolSettings?.last_error && (
          <Alert type="warning" showIcon title="最近一次自动任务错误" description={poolSettings.last_error} className="proxy-settings-error" style={{ marginTop: 8 }} />
        )}
      </Card>

      <Card
        size="small"
        className="proxy-pool-card"
        title={(
          <Space>
            <CloudDownloadOutlined />
            <span>Hunter 查询语法</span>
            <Tag>{queries.filter((query) => query.enabled).length} / {queries.length} 启用</Tag>
          </Space>
        )}
        extra={(
          <Space wrap>
            <Button size="small" icon={<PlusOutlined />} onClick={openNewQuery}>新增语法</Button>
            <Button size="small" icon={<ReloadOutlined />} loading={queriesLoading} onClick={() => void refreshQueries()}>刷新</Button>
          </Space>
        )}
      >
        <Typography.Paragraph type="secondary">
          每条启用的语法会独立请求 Hunter，结果按 ip:port 去重后加入代理池。语法字符串保存原样，请求时会自动做 URL-safe base64 和 URL 编码。
        </Typography.Paragraph>
        <Table
          rowKey="id"
          size="small"
          loading={queriesLoading}
          pagination={false}
          scroll={{ x: 1450 }}
          dataSource={queries}
          columns={queryColumns}
          locale={{ emptyText: '暂无 Hunter 语法' }}
        />
      </Card>

      <Modal
        title={editingQuery ? '编辑 Hunter 语法' : '新增 Hunter 语法'}
        open={queryModalOpen}
        okText="保存"
        cancelText="取消"
        confirmLoading={savingQuery}
        onOk={() => void saveQuery()}
        onCancel={() => { if (!savingQuery) setQueryModalOpen(false) }}
        width={720}
      >
        <Form form={queryForm} layout="vertical" size="small">
          <Form.Item name="label" label="名称">
            <Input placeholder="例如：SOCKS5 中国电信" maxLength={120} />
          </Form.Item>
          <Form.Item name="syntax" label="Hunter 查询语法" rules={[{ required: true, message: '请输入查询语法' }]}>
            <Input.TextArea rows={4} placeholder='protocol=="socks5"&&ip.country="CN"' />
          </Form.Item>
          <div className="settings-form-grid">
            <Form.Item name="pages" label="页数" rules={[{ required: true }]}>
              <InputNumber min={1} max={5} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item name="page_size" label="每页条数" rules={[{ required: true }]}>
              <InputNumber min={1} max={50} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item name="enabled" label="启用" valuePropName="checked">
              <Switch />
            </Form.Item>
          </div>
        </Form>
      </Modal>

      <Modal
        title="批量导入代理"
        open={importOpen}
        okText="导入"
        cancelText="取消"
        confirmLoading={importing}
        okButtonProps={{ disabled: !importContent.trim() }}
        onOk={() => void importBatch()}
        onCancel={() => { if (!importing) setImportOpen(false) }}
      >
        <Typography.Paragraph type="secondary">每行一个 HTTP / SOCKS5 地址，或粘贴 JSON 代理数组。支持包含 proxies 数组的 JSON 文件，每批最多 1000 个；重复入口会跳过。</Typography.Paragraph>
        <Upload
          accept=".txt,.json"
          showUploadList={false}
          beforeUpload={(file) => {
            if (file.size > 1_000_000) {
              message.error('文件不能超过 1 MB')
            } else {
              void file.text().then((text) => { setImportContent(text); setImportResult(null) }).catch(() => message.error('无法读取文件'))
            }
            return false
          }}
        >
          <Button icon={<UploadOutlined />} disabled={importing}>读取 TXT / JSON 文件</Button>
        </Upload>
        <Input.TextArea
          rows={9}
          value={importContent}
          onChange={(event) => { setImportContent(event.target.value); setImportResult(null) }}
          placeholder={'socks5://user:password@host:1080\nhttp://host:8080'}
          aria-label="批量代理地址或 JSON"
          style={{ marginTop: 12 }}
        />
        {importResult && <Alert
          type={importResult.invalid ? 'warning' : 'success'}
          showIcon
          title={`新增 ${importResult.added} 个，重复 ${importResult.duplicates} 个，无效 ${importResult.invalid} 个`}
          description={importResult.errors.slice(0, 20).map((item) => <div key={item.line}>第 {item.line} 行：{item.detail}</div>)}
          style={{ marginTop: 12 }}
        />}
      </Modal>
    </div>
  )
}
