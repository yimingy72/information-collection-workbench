import { useEffect, useState } from "react";
import { Button, Collapse, Drawer, Space, Table } from "antd";
import { SettingOutlined } from "@ant-design/icons";
import {
  HealthBar,
  LoadError,
  PageHeading,
  Pill,
  number,
} from "../components/ui";
import { ProxyNodes } from "../components/ProxyNodes";
import { ProxyChannels } from "../components/ProxyChannels";
import { HunterRules } from "../components/HunterRules";
import { ProxyPolicy } from "../components/ProxyPolicy";
import { ProxyInventory } from "../components/ProxyInventory";
import { listProxySourceRuns } from "../api";
import { formatDate } from "../formatters";
import { useResource } from "../hooks/useResource";
import type { ProxyHealth, ProxyInventoryMode, ProxySourceRun } from "../types";

function settingsSection(route: string) {
  const section = new URLSearchParams(route.split("?")[1]).get("section");
  return section === "hunter" || section === "policy" || section === "channels"
    ? section
    : undefined;
}

export default function ProxySettingsPage({
  health,
  onHealthChange,
  route = "proxies",
}: {
  health?: ProxyHealth;
  onHealthChange: () => void;
  route?: string;
}) {
  const [settings, setSettings] = useState(!!settingsSection(route));
  const [sections, setSections] = useState<string[]>([
    settingsSection(route) ?? "channels",
  ]);
  const [mode, setMode] = useState<ProxyInventoryMode>();
  const [revision, setRevision] = useState(0);
  const runs = useResource(listProxySourceRuns);
  useEffect(() => {
    const section = settingsSection(route);
    if (section) {
      setSettings(true);
      setSections([section]);
    }
  }, [route]);
  useEffect(() => {
    const timer = setInterval(() => {
      if (!document.hidden) void runs.reload();
    }, 10000);
    return () => clearInterval(timer);
  }, [runs.reload]);
  const changed = () => {
    onHealthChange();
    void runs.reload();
  };
  return (
    <div className="page proxies-page">
      <PageHeading
        eyebrow="NETWORK INFRASTRUCTURE"
        title="代理池"
        description="查看节点与近期更新，按明确授权清单新增或复查。"
      />
      <section className="panel proxy-health-panel">
        <HealthBar health={health} compact />
      </section>
      <section className="panel proxy-workspace">
        <div className="table-toolbar">
          <div>
            <h2 className="inline-heading">代理节点</h2>
            <p className="muted">
              刷新列表只读取已保存数据；新增与复查分别提交逐节点授权清单。
            </p>
          </div>
          <Button icon={<SettingOutlined />} onClick={() => setSettings(true)}>
            来源与调度设置
          </Button>
        </div>
        <ProxyNodes
          refreshKey={revision}
          onHealthChange={changed}
          onInventory={setMode}
        />
      </section>
      <section className="panel proxy-workspace">
        <div className="table-toolbar">
          <div>
            <h2 className="inline-heading">近期更新结果</h2>
            <p className="muted">授权清单操作与既有来源任务，最近 10 次。</p>
          </div>
          <Button onClick={() => void runs.reload()} loading={runs.loading}>
            刷新运行记录
          </Button>
        </div>
        {runs.error && (
          <LoadError message={runs.error} retry={() => void runs.reload()} />
        )}
        <Table<ProxySourceRun>
          rowKey={(run) => run.run_id ?? run.id!}
          dataSource={runs.data?.items ?? []}
          loading={runs.loading}
          pagination={false}
          scroll={{ x: 850 }}
          columns={[
            {
              title: "操作 / 范围",
              render: (_, run) => (
                <div>
                  {run.phase?.startsWith("inventory_")
                    ? run.phase === "inventory_add"
                      ? "新增授权清单内节点"
                      : "复查授权清单内已有节点"
                    : `既有来源任务 · ${run.source_ids?.join(" / ") ?? "来源未记录"}`}
                  <small className="block muted">
                    {formatDate(run.started_at)}
                  </small>
                </div>
              ),
            },
            {
              title: "状态",
              render: (_, run) => (
                <Pill
                  tone={
                    run.status === "failed"
                      ? "danger"
                      : run.status === "partial"
                        ? "warning"
                        : run.status === "succeeded"
                          ? "success"
                          : "info"
                  }
                >
                  {{
                    succeeded: "完成",
                    partial: "部分完成",
                    failed: "失败",
                    running: "运行中",
                    queued: "排队中",
                  }[run.status] ?? run.status}
                </Pill>
              ),
            },
            {
              title: "结果",
              render: (_, run) =>
                run.phase?.startsWith("inventory_") ? (
                  <span>
                    清单 {number(run.summary?.unique)} · 新增{" "}
                    {number(run.summary?.added)} · 检测{" "}
                    {number(run.summary?.checked)} · 失败{" "}
                    {number(run.summary?.failed)} · 跳过{" "}
                    {number(run.summary?.skipped)} · 缺失{" "}
                    {number(run.summary?.missing)}
                  </span>
                ) : (
                  <span>
                    获取 {number(run.fetched)} · 新增 {number(run.added)} · 通过{" "}
                    {number(run.global_ok)}
                  </span>
                ),
            },
            {
              title: "说明",
              render: (_, run) =>
                (Array.isArray(run.summary?.errors)
                  ? run.summary.errors.join("；")
                  : "") ||
                run.message ||
                run.phase ||
                "—",
            },
          ]}
        />
      </section>
      <Drawer
        title="代理池设置"
        open={settings}
        onClose={() => setSettings(false)}
        size={1100}
      >
        <Space direction="vertical" style={{ width: "100%" }}>
          <Collapse
            activeKey={sections}
            onChange={(keys) =>
              setSections(typeof keys === "string" ? [keys] : keys)
            }
            items={[
              {
                key: "channels",
                label: "来源设置 · 免费渠道与 Hunter",
                children: <ProxyChannels />,
              },
              {
                key: "hunter",
                label: "Hunter 规则 · 既有语法与计费",
                children: <HunterRules />,
              },
              {
                key: "policy",
                label: "调度与探活策略",
                children: <ProxyPolicy />,
              },
            ]}
          />
        </Space>
      </Drawer>
      {mode && (
        <ProxyInventory
          key={mode}
          mode={mode}
          onClose={() => setMode(undefined)}
          onSaved={() => {
            setRevision((n) => n + 1);
            changed();
          }}
        />
      )}
    </div>
  );
}
