import { useEffect, useState } from "react";
import { App, Button, Form, InputNumber, Skeleton } from "antd";
import { getProxyPoolSettings, saveProxyPoolSettings } from "../api";
import { LoadError, errorText } from "./ui";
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
    <div style={{ padding: "24px 20px" }}>
      <div>
        <h2 className="inline-heading">调度与探活策略</h2>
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
              >
                <InputNumber min={1} max={168} precision={2} suffix="小时" />
              </Form.Item>
              <Form.Item
                name="probe_minutes"
                label="探活间隔"
                rules={[{ required: true, message: "请输入探活间隔" }]}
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
    </div>
  );
}
