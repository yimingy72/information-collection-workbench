import { useEffect, useState } from 'react'
import {
  ApiOutlined,
  DatabaseOutlined,
  SaveOutlined,
} from '@ant-design/icons'
import {
  App,
  Button,
  Card,
  Form,
  Input,
  Segmented,
} from 'antd'
import {
  getSettings,
  saveSubdomainApi,
} from '../api'
import type { SettingsView, SubdomainApiValues } from '../types'
import { ProxySettingsPage } from './ProxySettingsPage'

type SettingsSection = 'sources' | 'proxy'

export function SettingsPage() {
  const { message } = App.useApp()
  const [subdomainApiForm] = Form.useForm<SubdomainApiValues>()
  const [settings, setSettings] = useState<SettingsView | null>(null)
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('sources')
  const [loading, setLoading] = useState(true)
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

  const dataSourceTab = (
    <div className="settings-source-page">
      <Card
        title="子域名情报源"
        size="small"
        loading={loading}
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
