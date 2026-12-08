import { useState } from "react";
import {
  App,
  Button,
  Form,
  InputNumber,
  Modal,
  Space,
  Switch,
  Table,
  Tooltip,
} from "antd";
import type { TableProps } from "antd";
import { EditOutlined, ReloadOutlined } from "@ant-design/icons";
import { api, getProxySources } from "../api";
import { LoadError, Pill, errorText, number } from "./ui";
import { formatDate } from "../formatters";
import { useResource } from "../hooks/useResource";
import type { ProxySource } from "../types";
import { PROXY_SOURCE_LABELS } from "./ProxyNodes";

/** `PATCH /proxy-sources/{id}` accepts exactly enabled + refresh_seconds. */
const patchProxySource = (
  id: string,
  body: { enabled?: boolean; refresh_seconds?: number },
) =>
  api<ProxySource>(`/api/v1/proxy-sources/${id}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });

export const formatRefreshSeconds = (seconds: number) => {
  if (seconds % 86400 === 0) return `${seconds / 86400} 天`;
  if (seconds % 3600 === 0) return `${seconds / 3600} 小时`;
  if (seconds % 60 === 0) return `${seconds / 60} 分钟`;
  return `${seconds} 秒`;
};

export const proxyChannelSourceLabel = (source: {
  id: string;
  label: string;
  kind: string;
}) =>
  PROXY_SOURCE_LABELS[source.id] ??
  source.label ??
  (source.kind === "hunter" ? "Hunter 精准代理" : "公开列表来源");

export const proxyChannelStatusLabel = (status?: string | null) =>
  ({
    succeeded: "成功",
    partial: "部分完成",
    failed: "失败",
    blocked: "受阻",
    running: "运行中",
    done: "完成",
  })[status ?? ""] ??
  status ??
  "暂无结果";

export function ProxyChannels() {
  const { message } = App.useApp();
  const resource = useResource(getProxySources);
  const [busy, setBusy] = useState<string>();
  const [editing, setEditing] = useState<ProxySource>();
  const [form] = Form.useForm();
  const watchedSeconds = Form.useWatch("refresh_seconds", form);
  const toggle = async (source: ProxySource, enabled: boolean) => {
    setBusy(source.id);
    try {
      await patchProxySource(source.id, { enabled });
      void resource.reload();
    } catch (error) {
      message.error(errorText(error));
    } finally {
      setBusy(undefined);
    }
  };
  const saveInterval = async () => {
    if (!editing) return;
    const values = await form.validateFields();
    setBusy(editing.id);
    try {
      await patchProxySource(editing.id, {
        refresh_seconds: Number(values.refresh_seconds),
      });
      message.success("来源刷新间隔已更新");
      setEditing(undefined);
      void resource.reload();
    } catch (error) {
      message.error(errorText(error));
    } finally {
      setBusy(undefined);
    }
  };
  const columns: TableProps<ProxySource>["columns"] = [
    {
      title: "来源",
      render: (_, source) => (
        <div>
          <strong>{proxyChannelSourceLabel(source)}</strong>
          <small className="block muted">
            {source.kind === "hunter" ? "Hunter" : "免费渠道"} ·{" "}
            {source.protocols.join(" / ")}
          </small>
        </div>
      ),
    },
    {
      title: "启用 / 配置",
      render: (_, source) => (
        <Space>
          <Switch
            size="small"
            checked={source.enabled}
            aria-label={`${source.enabled ? "停用" : "启用"}来源 ${source.label}`}
            disabled={!!busy || source.running}
            onChange={(enabled) => void toggle(source, enabled)}
          />
          <Pill tone={source.configured ? "success" : "warning"}>
            {source.configured ? "已配置" : "缺少 Key，跳过"}
          </Pill>
        </Space>
      ),
    },
    {
      title: "最近运行结果",
      render: (_, source) => (
        <div>
          <span>
            {source.running
              ? "运行中"
              : proxyChannelStatusLabel(source.stats?.status)}
          </span>
          <small className="block muted">
            {formatDate(source.last_run_at)} · 新增{" "}
            {number(source.stats?.added)} · 检测通过{" "}
            {number(source.stats?.global_ok)}
          </small>
          {source.last_error && (
            <small className="field-error">{source.last_error}</small>
          )}
        </div>
      ),
    },
    {
      title: "计费 / 调度",
      render: (_, source) => (
        <div>
          <span>
            {source.kind === "hunter"
              ? "查询消耗共享 Hunter 额度；打开设置不查询余额"
              : "免费来源，无 Hunter 查询费用"}
          </span>
          <small className="block muted">
            每 {formatRefreshSeconds(source.refresh_seconds)} 刷新 · 下次{" "}
            {formatDate(source.next_due_at)}
          </small>
        </div>
      ),
    },
    {
      title: "操作",
      width: 92,
      render: (_, source) => (
        <Tooltip title="调整刷新间隔（300–604800 秒）">
          <Button
            size="small"
            icon={<EditOutlined />}
            aria-label={`调整 ${source.label} 的刷新间隔`}
            disabled={!!busy || source.running}
            onClick={() => setEditing(source)}
          >
            调度
          </Button>
        </Tooltip>
      ),
    },
  ];
  return (
    <>
      <div className="table-toolbar">
        <div>
          <h2 className="inline-heading">来源设置</h2>
          <p className="muted">
            管理既有来源的启用与调度意图；主页面的授权清单更新不调用这些来源。
          </p>
        </div>
        <Button
          loading={resource.loading}
          onClick={() => void resource.reload()}
        >
          <ReloadOutlined /> 刷新来源状态
        </Button>
      </div>
      {resource.error && (
        <LoadError
          message={resource.error}
          retry={() => void resource.reload()}
        />
      )}
      <Table<ProxySource>
        rowKey="id"
        columns={columns}
        dataSource={resource.data?.items ?? []}
        loading={resource.loading}
        pagination={false}
        scroll={{ x: 760 }}
      />
      <p className="table-inline-note">
        启用开关影响既有后台调度，Hunter 已启用且配置 Key
        时会按原计划消耗额度；来源标签不代表节点获授权。此处不提供公开节点搜索、探测与自动入池的一键操作。
      </p>
      <Modal
        title={`调整刷新间隔 · ${editing ? proxyChannelSourceLabel(editing) : ""}`}
        open={!!editing}
        onCancel={() => setEditing(undefined)}
        onOk={() => void saveInterval()}
        okText="保存间隔"
        cancelText="取消"
        confirmLoading={!!editing && busy === editing.id}
        destroyOnHidden
      >
        <Form
          key={editing?.id}
          form={form}
          layout="vertical"
          initialValues={{ refresh_seconds: editing?.refresh_seconds }}
          onFinish={() => void saveInterval()}
        >
          <Form.Item
            name="refresh_seconds"
            label="刷新间隔（秒）"
            extra="300–604800 秒（5 分钟–7 天）。保存后由既有后台调度按新间隔执行。"
            rules={[
              { required: true, message: "请输入刷新间隔" },
              {
                type: "number",
                min: 300,
                max: 604800,
                message: "刷新间隔须为 300–604800 秒",
              },
            ]}
          >
            <InputNumber
              min={300}
              max={604800}
              precision={0}
              style={{ width: "100%" }}
              suffix="秒"
            />
          </Form.Item>
          <p className="field-help">
            {watchedSeconds
              ? `当前填写：每 ${formatRefreshSeconds(Number(watchedSeconds))}`
              : "以秒为单位；不会立即触发采集。"}
          </p>
        </Form>
      </Modal>
    </>
  );
}
