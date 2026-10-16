import { useEffect, useState } from 'react'
import {
  ApiOutlined,
  DeleteOutlined,
  PlusOutlined,
  ReloadOutlined,
  UploadOutlined,
} from '@ant-design/icons'
import {
  Alert,
  App,
  Button,
  Card,
  Form,
  Input,
  Modal,
  Popconfirm,
  Space,
  Table,
  Tag,
  Typography,
  Upload,
} from 'antd'
import type { TableProps } from 'antd'
import {
  createManualProxy,
  deleteManualProxy,
  deleteManualProxies,
  getSettings,
  importManualProxies,
  testManualProxy,
  toggleManualProxy,
} from '../api'
import { formatDate } from '../formatters'
import type { ManualProxy, ManualProxyImport } from '../types'

type ProxyFormValues = { proxy_url: string }

const statusTag = (status: string, enabled: boolean) => {
  if (status === 'ready' && enabled) return <Tag color="success">接口连通</Tag>
  if (status === 'testing') return <Tag color="processing">检测中</Tag>
  if (status === 'error') return <Tag color="error">异常</Tag>
  if (status === 'disabled' || !enabled) return <Tag>已停用</Tag>
  return <Tag color="warning">待检测</Tag>
}

const displayAddress = (proxy: ManualProxy) => {
  const auth = proxy.username ? `${proxy.username}:****@` : ''
  const host = proxy.host.includes(':') ? `[${proxy.host}]` : proxy.host
  return `${proxy.scheme}://${auth}${host}:${proxy.port}`
}

export function ProxySettingsPage({ embedded = false }: { embedded?: boolean }) {
  const { message } = App.useApp()
  const [form] = Form.useForm<ProxyFormValues>()
  const [proxies, setProxies] = useState<ManualProxy[]>([])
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

  const refresh = async () => {
    setLoading(true)
    try {
      const settings = await getSettings()
      setProxies(settings.manual_proxies ?? [])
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

  useEffect(() => {
    void refresh()
  }, [])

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
      render: (_: unknown, proxy) => statusTag(proxy.status, proxy.enabled),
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

  return (
    <div className={embedded ? 'proxy-settings-page' : 'page proxy-settings-page'}>
      <Card
        size="small"
        title={(
          <Space>
            <ApiOutlined />
            <span>HTTP / SOCKS5 代理池</span>
            <Tag color="success">{proxies.filter((proxy) => proxy.enabled && proxy.status === 'ready').length} 个连通</Tag>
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
