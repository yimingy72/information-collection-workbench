import { useEffect, useRef, useState } from 'react'
import {
  ApiOutlined,
  DatabaseOutlined,
  LogoutOutlined,
  QrcodeOutlined,
  SaveOutlined,
} from '@ant-design/icons'
import {
  Alert,
  App,
  Button,
  Card,
  Flex,
  Form,
  Input,
  Segmented,
  Space,
  Table,
  Tag,
  Typography,
} from 'antd'
import type { TableProps } from 'antd'
import {
  cancelQrLogin,
  clearSession,
  getSettings,
  pollQrLogin,
  saveSubdomainApi,
  startQrLogin,
} from '../api'
import { formatDate } from '../formatters'
import type { SessionProviderId, SettingsView, SubdomainApiValues } from '../types'
import { ProxySettingsPage } from './ProxySettingsPage'

type SettingsSection = 'sources' | 'proxy'

const sessionTag = (status: SettingsView['sessions'][number]['status']) => {
  if (status === 'logged_in') return <Tag color="success">已登录</Tag>
  if (status === 'expired') return <Tag color="warning">已过期</Tag>
  return <Tag>未登录</Tag>
}

function QrLogin({ provider, onSuccess }: { provider: SessionProviderId; onSuccess: () => void }) {
  const { message } = App.useApp()
  const [starting, setStarting] = useState(false)
  const [qr, setQr] = useState<{ sessionId: string; image: string } | null>(null)
  const [scanned, setScanned] = useState(false)
  const timer = useRef<number | null>(null)
  const cancelled = useRef(false)

  const clearTimer = () => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current)
      timer.current = null
    }
  }

  useEffect(
    () => () => {
      cancelled.current = true
      clearTimer()
    },
    [],
  )

  const poll = async (sessionId: string) => {
    try {
      const result = await pollQrLogin(provider, sessionId)
      if (cancelled.current) return
      if (result.status === 'scanned') {
        setScanned(true)
        timer.current = window.setTimeout(() => void poll(sessionId), 1200)
        return
      }
      if (result.status === 'success') {
        clearTimer()
        setQr(null)
        setScanned(false)
        onSuccess()
        message.success('扫码登录成功')
        return
      }
      if (result.status === 'failed' || result.status === 'expired') {
        clearTimer()
        setQr(null)
        setScanned(false)
        message.warning(result.status === 'expired' ? '二维码已过期，请重新获取' : '扫码登录失败，请重试')
        return
      }
      timer.current = window.setTimeout(() => void poll(sessionId), 1200)
    } catch {
      if (cancelled.current) return
      timer.current = window.setTimeout(() => void poll(sessionId), 2500)
    }
  }

  const start = async () => {
    setStarting(true)
    try {
      const data = await startQrLogin(provider)
      cancelled.current = false
      setScanned(false)
      setQr({ sessionId: data.session_id, image: data.image_base64 })
      void poll(data.session_id)
    } catch (error) {
      message.error(error instanceof Error ? error.message : '二维码获取失败')
    } finally {
      setStarting(false)
    }
  }

  const cancel = async () => {
    cancelled.current = true
    clearTimer()
    const current = qr
    setQr(null)
    setScanned(false)
    if (current) {
      try {
        await cancelQrLogin(provider, current.sessionId)
      } catch {
        // The server-side QR session expires automatically.
      }
    }
  }

  if (qr) {
    return (
      <Flex vertical gap={8} align="center">
        <img className="qr-image" src={`data:image/png;base64,${qr.image}`} alt="扫码登录" />
        <Typography.Text type="secondary">{scanned ? '已扫码，请在手机上确认' : '手机扫码确认登录'}</Typography.Text>
        <Button size="small" onClick={() => void cancel()}>取消</Button>
      </Flex>
    )
  }

  return (
    <Button size="small" icon={<QrcodeOutlined />} loading={starting} onClick={() => void start()}>
      扫码登录
    </Button>
  )
}

export function SettingsPage() {
  const { message } = App.useApp()
  const [subdomainApiForm] = Form.useForm<SubdomainApiValues>()
  const [settings, setSettings] = useState<SettingsView | null>(null)
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('sources')
  const [loading, setLoading] = useState(true)
  const [loggingOut, setLoggingOut] = useState<SessionProviderId | null>(null)
  const [savingSubdomainApi, setSavingSubdomainApi] = useState(false)

  const applySettings = (next: SettingsView) => {
    setSettings(next)
    subdomainApiForm.setFieldsValue({
      fofa_email: next.subdomain_api?.fofa_email || '',
      fofa_key: undefined,
      hunter_key: undefined,
    })
  }

  const refresh = async () => {
    try {
      applySettings(await getSettings())
    } catch (error) {
      message.error(error instanceof Error ? error.message : '无法读取基础配置')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void refresh()
  }, [])

  const saveSubdomainApiSettings = async () => {
    setSavingSubdomainApi(true)
    try {
      const values = await subdomainApiForm.validateFields()
      const payload: SubdomainApiValues = {
        fofa_email: (values.fofa_email || '').trim(),
      }
      const fofaKey = (values.fofa_key || '').trim()
      const hunterKey = (values.hunter_key || '').trim()
      if (fofaKey) payload.fofa_key = fofaKey
      if (hunterKey) payload.hunter_key = hunterKey
      if (payload.fofa_email && !payload.fofa_key && !settings?.subdomain_api.has_fofa_key) {
        message.error('配置 FOFA 时需要填写 API Key')
        return
      }
      applySettings(await saveSubdomainApi(payload))
      subdomainApiForm.setFieldsValue({ fofa_key: undefined, hunter_key: undefined })
      message.success('子域名数据源已保存')
    } catch (error) {
      if (error instanceof Error) message.error(error.message)
    } finally {
      setSavingSubdomainApi(false)
    }
  }

  const onLogout = async (sessionProvider: SessionProviderId) => {
    setLoggingOut(sessionProvider)
    try {
      applySettings(await clearSession(sessionProvider))
      message.success('已退出')
    } catch (error) {
      message.error(error instanceof Error ? error.message : '退出失败')
    } finally {
      setLoggingOut(null)
    }
  }

  const sessionColumns: TableProps<SettingsView['sessions'][number]>['columns'] = [
    { title: '数据源', dataIndex: 'label', width: 160 },
    {
      title: '状态',
      dataIndex: 'status',
      width: 100,
      render: (status: SettingsView['sessions'][number]['status']) => sessionTag(status),
    },
    {
      title: '过期时间',
      dataIndex: 'expires_at',
      width: 220,
      render: (value: string | null | undefined, row) => {
        if (row.status === 'logged_out') return '-'
        return value ? formatDate(value) : '未记录'
      },
    },
    {
      title: '操作',
      key: 'actions',
      width: 140,
      render: (_: unknown, row) => (
        row.status === 'logged_in' ? (
          <Button
            type="link"
            size="small"
            icon={<LogoutOutlined />}
            loading={loggingOut === row.provider}
            onClick={() => void onLogout(row.provider)}
          >
            退出
          </Button>
        ) : (
          <QrLogin provider={row.provider} onSuccess={() => void refresh()} />
        )
      ),
    },
  ]

  const dataSourceTab = (
    <div className="settings-source-page">
      <Card title="数据源登录" size="small" loading={loading}>
        <Table
          className="settings-source-table"
          rowKey="provider"
          size="small"
          pagination={false}
          dataSource={settings?.sessions ?? []}
          columns={sessionColumns}
        />
      </Card>
      <Card
        title="子域名情报源"
        size="small"
        extra={(
          <Button size="small" icon={<SaveOutlined />} loading={savingSubdomainApi} onClick={() => void saveSubdomainApiSettings()}>
            保存
          </Button>
        )}
      >
        <Form form={subdomainApiForm} size="small" layout="vertical" className="subdomain-api-form">
          <div className="settings-form-grid">
            <Form.Item name="fofa_email" label="FOFA 邮箱">
              <Input autoComplete="off" placeholder="fofa.info 账号邮箱" />
            </Form.Item>
            <Form.Item name="fofa_key" label="FOFA API Key">
              <Input.Password autoComplete="new-password" placeholder={settings?.subdomain_api.has_fofa_key ? '已保存，留空不修改' : 'fofa.info API Key'} />
            </Form.Item>
            <Form.Item name="hunter_key" label="Hunter API Key">
              <Input.Password autoComplete="new-password" placeholder={settings?.subdomain_api.has_hunter_key ? '已保存，留空不修改' : 'hunter.qianxin.com API Key'} />
            </Form.Item>
          </div>
        </Form>
      </Card>
    </div>
  )

  const proxyPoolTab = <ProxySettingsPage embedded />

  return (
    <div className="page settings-page">
      <div className="settings-section-switch">
        <Segmented
          size="small"
          value={settingsSection}
          options={[
            { value: 'sources', label: '数据源配置', icon: <DatabaseOutlined /> },
            { value: 'proxy', label: '代理池配置', icon: <ApiOutlined /> },
          ]}
          onChange={(value) => setSettingsSection(value as SettingsSection)}
        />
      </div>
      <div className="settings-section-content">
        {settingsSection === 'sources' ? dataSourceTab : proxyPoolTab}
      </div>
    </div>
  )
}
