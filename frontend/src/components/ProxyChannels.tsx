import { App, Button, Space, Switch, Table } from "antd";
import type { TableProps } from "antd";
import { useState } from "react";
import { getProxySources, updateProxySource } from "../api";
import { LoadError, Pill, errorText, number } from "./ui";
import { formatDate } from "../formatters";
import { useResource } from "../hooks/useResource";
import type { ProxySource } from "../types";

export function ProxyChannels() {
  const { message } = App.useApp();
  const resource = useResource(getProxySources);
  const [busy, setBusy] = useState<string>();
  const columns: TableProps<ProxySource>["columns"] = [
    {
      title: "来源",
      render: (_, source) => (
        <div>
          <strong>{source.label}</strong>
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
            aria-label={`启用来源 ${source.label}`}
            disabled={!!busy || source.running}
            onChange={async (enabled) => {
              setBusy(source.id);
              try {
                await updateProxySource(source.id, enabled);
                void resource.reload();
              } catch (error) {
                message.error(errorText(error));
              } finally {
                setBusy(undefined);
              }
            }}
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
              : source.stats?.status
                ? ({
                    succeeded: "成功",
                    partial: "部分完成",
                    failed: "失败",
                    blocked: "受阻",
                  }[source.stats.status] ?? source.stats.status)
                : "暂无结果"}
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
            既有调度：每 {Math.round(source.refresh_seconds / 60)} 分钟 · 下次{" "}
            {formatDate(source.next_due_at)}
          </small>
        </div>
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
          刷新来源状态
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
        scroll={{ x: 1000 }}
      />
      <p className="table-inline-note">
        启用开关影响既有后台调度，Hunter 已启用且配置 Key
        时会按原计划消耗额度；来源标签不代表节点获授权。此处不提供公开节点搜索、探测与自动入池的一键操作。
      </p>
    </>
  );
}
