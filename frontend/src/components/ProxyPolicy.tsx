import { useEffect, useState } from "react";
import { App, Button, Form, InputNumber, Skeleton } from "antd";
import { SafetyCertificateOutlined } from "@ant-design/icons";
import { getProxyPoolSettings, saveProxyPoolSettings } from "../api";
import { LoadError, Pill, errorText } from "./ui";
import { formatDate } from "../formatters";
import { useResource } from "../hooks/useResource";

export function ProxyPolicy() {
  const { message } = App.useApp();
  const resource = useResource(getProxyPoolSettings);
  const [form] = Form.useForm();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!resource.data) return;
    form.setFieldsValue({
      fetch_hours: resource.data.fetch_interval_seconds / 3600,
      probe_minutes: resource.data.probe_interval_seconds / 60,
      probe_concurrency: resource.data.probe_concurrency,
      failure_threshold: resource.data.failure_threshold,
      cleanup_days: resource.data.cleanup_days,
    });
  }, [resource.data, form]);
  return (
    <div className="policy-layout">
      <div>
        <h2 className="inline-heading">调度与探活策略</h2>
        <p className="muted">以人类可读的时间单位配置，保存时转换为秒。</p>
        {resource.error && (
          <LoadError
            message={resource.error}
            retry={() => void resource.reload()}
          />
        )}
        {resource.loading ? (
          <Skeleton active />
        ) : (
          <Form
            layout="vertical"
            form={form}
            requiredMark={false}
            onFinish={async (values) => {
              setBusy(true);
              setError(undefined);
              try {
                await saveProxyPoolSettings({
                  fetch_interval_seconds: Math.round(values.fetch_hours * 3600),
                  probe_interval_seconds: Math.round(values.probe_minutes * 60),
                  probe_concurrency: values.probe_concurrency,
                  failure_threshold: values.failure_threshold,
                  cleanup_days: values.cleanup_days,
                });
                message.success("调度策略已保存");
                void resource.reload();
              } catch (error) {
                setError(errorText(error));
              } finally {
                setBusy(false);
              }
            }}
          >
            <div className="form-two-columns">
              <Form.Item
                name="fetch_hours"
                label="Hunter 拉取间隔"
                rules={[{ required: true, message: "请输入拉取间隔" }]}
                extra="范围 1–168 小时"
              >
                <InputNumber min={1} max={168} precision={2} suffix="小时" />
              </Form.Item>
              <Form.Item
                name="probe_minutes"
                label="探活间隔"
                rules={[{ required: true, message: "请输入探活间隔" }]}
                extra="范围 5–43,200 分钟"
              >
                <InputNumber min={5} max={43200} precision={2} suffix="分钟" />
              </Form.Item>
              <Form.Item
                name="probe_concurrency"
                label="探活并发"
                rules={[{ required: true }]}
              >
                <InputNumber min={1} max={20} precision={0} suffix="个" />
              </Form.Item>
              <Form.Item
                name="failure_threshold"
                label="连续失败阈值"
                rules={[{ required: true }]}
              >
                <InputNumber min={1} max={20} precision={0} suffix="次" />
              </Form.Item>
              <Form.Item
                name="cleanup_days"
                label="失效节点保留时间"
                rules={[{ required: true }]}
              >
                <InputNumber min={1} max={365} precision={0} suffix="天" />
              </Form.Item>
            </div>
            {error && <p className="field-error">{error}</p>}
            <Button
              type="primary"
              htmlType="submit"
              loading={busy}
              disabled={!resource.data}
            >
              保存调度策略
            </Button>
          </Form>
        )}
        <p className="field-help">
          最近保存 {formatDate(resource.data?.updated_at)}
        </p>
      </div>
      <aside className="policy-guardrails">
        <SafetyCertificateOutlined />
        <h3>共享预算护栏</h3>
        <Pill>只读 · 不可绕过</Pill>
        <ul>
          <li>每入口 5 次 / 8 秒，完成后至少间隔 0.4 秒。</li>
          <li>单页租约，全局最多 40 个在途请求。</li>
          <li>真实 429 按共享冷却与 Retry-After 等待。</li>
          <li>连续创宇盾从 8 秒起平滑递增退避。</li>
          <li>重新认证、重启与换库均不会清零额度。</li>
          <li>不检测出口 IP，不回落直连。</li>
        </ul>
        <a href="#subdomain-sources">管理共享 Hunter 密钥 →</a>
      </aside>
    </div>
  );
}
