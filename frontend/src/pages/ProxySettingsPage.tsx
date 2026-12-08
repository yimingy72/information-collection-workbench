import { useEffect, useState } from "react";
import {
  Alert,
  Button,
  Collapse,
  Drawer,
  Popover,
  Space,
  Table,
} from "antd";
import { InfoCircleOutlined, SettingOutlined } from "@ant-design/icons";
import {
  HealthBar,
  LoadError,
  PageHeading,
  Pill,
  number,
} from "../components/ui";
import { ProxyNodes, proxySourceLabel } from "../components/ProxyNodes";
import { ProxyChannels } from "../components/ProxyChannels";
import { HunterRules } from "../components/HunterRules";
import { ProxyPolicy } from "../components/ProxyPolicy";
import { ProxyInventory } from "../components/ProxyInventory";
import {
  getProxyInventoryStatus,
  getSettings,
  listProxyPool,
  listProxySourceRuns,
} from "../api";
import { formatDate } from "../formatters";
import { useResource } from "../hooks/useResource";
import type { ProxyHealth, ProxyInventoryMode, ProxySourceRun } from "../types";

function settingsSection(route: string) {
  const section = new URLSearchParams(route.split("?")[1]).get("section");
  return section === "hunter" || section === "policy" || section === "channels"
    ? section
    : undefined;
}

export const proxyRunStatusLabels: Record<string, string> = {
  succeeded: "完成",
  partial: "部分完成",
  failed: "失败",
  running: "运行中",
  queued: "排队中",
  done: "完成",
};

export const proxyRunPhaseLabels: Record<string, string> = {
  done: "完成",
  probing: "测活中",
  fetching: "拉取中",
  starting: "启动中",
  queued: "排队中",
  publishing: "写库中",
  inventory_add: "新增授权清单内节点",
  inventory_recheck: "复查授权清单内已有节点",
};

export const proxyRunStatusLabel = (status?: string | null) =>
  (status && proxyRunStatusLabels[status]) || status || "—";

export const proxyRunPhaseLabel = (phase?: string | null) =>
  (phase && proxyRunPhaseLabels[phase]) || phase || "—";

/** Human readable scope: inventory actions plus dictionary-mapped sources. */
export const proxyRunScopeLabel = (run: ProxySourceRun) => {
  if (run.phase?.startsWith("inventory_"))
    return proxyRunPhaseLabel(run.phase);
  const sources = run.source_ids?.length
    ? run.source_ids.map((id) => proxySourceLabel(id)).join(" / ")
    : "来源未记录";
  return `既有来源任务 · ${sources}`;
};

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
  const inventory = useResource(getProxyInventoryStatus);
  const counts = useResource(
    async () => {
      const [settingsView, pool] = await Promise.all([
        getSettings(),
        listProxyPool({ limit: 1 }),
      ]);
      return {
        notice: settingsView.proxy_pool_notice,
        poolTotal: pool.total,
        dead: pool.counts?.dead ?? 0,
        manualTotal: settingsView.manual_proxies.length,
      };
    },
    [revision],
  );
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
    void counts.reload();
  };
  const total = health?.total ?? 0;
  const classified =
    (health?.ready ?? 0) +
    (health?.cooling ?? 0) +
    (health?.probing ?? 0) +
    (health?.dead ?? 0) +
    (health?.disabled ?? 0);
  const unclassified = Math.max(0, total - classified);
  const poolTotal = counts.data?.poolTotal;
  const manualTotal = counts.data?.manualTotal;
  return (
    <div className="page proxies-page">
      <PageHeading
        eyebrow="NETWORK INFRASTRUCTURE"
        title="代理池"
        description="持久池与手动入口分别管理、合并准入；检测共享冷却预算，不直连。"
      />
      <section className="panel proxy-health-panel">
        <HealthBar health={health} compact />
        <div
          style={{
            marginTop: 14,
            paddingTop: 12,
            borderTop: "1px solid var(--divider)",
            fontSize: 11,
            color: "var(--secondary)",
            display: "flex",
            flexWrap: "wrap",
            gap: "6px 18px",
          }}
        >
          <span>
            合计 <b>{number(total)}</b> = 持久池{" "}
            <b>{number(poolTotal)}</b> + 手动入口 <b>{number(manualTotal)}</b>
          </span>
          <span>
            可路由 <b>{number(health?.routable)}</b>
          </span>
          <span>
            未分类（未验证 / 异常） <b>{number(unclassified)}</b>
          </span>
          <span className="muted">健康条只按最终可用性分段，节点表含更多中间态。</span>
        </div>
        {counts.data?.notice && (
          <Alert
            style={{ marginTop: 12 }}
            type="warning"
            showIcon
            title="代理池提示"
            description={counts.data.notice}
          />
        )}
        {counts.error && (
          <LoadError
            message={counts.error}
            retry={() => void counts.reload()}
          />
        )}
      </section>
      <section className="panel proxy-workspace">
        <div className="table-toolbar">
          <div>
            <h2 className="inline-heading">代理节点</h2>
            <p className="muted">
              刷新列表只读取已保存数据；同步只处理服务端只读授权清单，无需重复填写节点。
            </p>
          </div>
          <Button icon={<SettingOutlined />} onClick={() => setSettings(true)}>
            来源与调度设置
          </Button>
        </div>
        {inventory.data?.enabled ? (
          <Alert
            type="success"
            showIcon
            title={`服务端授权清单 · ${number(inventory.data.count)} 个节点`}
            description={
              inventory.error ?? inventory.data.message ?? "管理通道可用"
            }
          />
        ) : (
          <Popover
            trigger="click"
            placement="bottomLeft"
            title="授权清单同步说明"
            content={
              <div style={{ maxWidth: 380, fontSize: 12, lineHeight: 1.8 }}>
                <p>
                  清单同步只经受文件权限保护的本地管理通道开放，浏览器需经 SSH
                  本地转发访问；普通 HTTP 页面无法同步。
                </p>
                <p>
                  无需再次填写节点；空清单不读库、不写库、不出站。冷却、租约与共享预算继续生效。
                </p>
                <p>
                  {inventory.error ??
                    inventory.data?.message ??
                    "正在读取管理通道状态"}
                </p>
              </div>
            }
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                padding: "8px 20px",
                borderTop: "1px solid var(--divider)",
                background: "var(--surface-alt)",
                fontSize: 11,
                color: "var(--secondary)",
                cursor: "help",
              }}
            >
              <InfoCircleOutlined />
              <span>
                清单同步默认关闭 · 仅限本地管理通道（当前为普通 HTTP
                访问，节点检测仍可用）
              </span>
              <span style={{ color: "var(--link)" }}>查看说明</span>
            </div>
          </Popover>
        )}
        <ProxyNodes
          inventoryEnabled={inventory.data?.enabled === true}
          refreshKey={revision}
          poolTotal={poolTotal}
          manualTotal={manualTotal}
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
                  {proxyRunScopeLabel(run)}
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
                        : ["succeeded", "done"].includes(run.status)
                          ? "success"
                          : "info"
                  }
                >
                  {proxyRunStatusLabel(run.status)}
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
                proxyRunPhaseLabel(run.phase),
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
          count={inventory.data?.count ?? 0}
          onClose={() => setMode(undefined)}
          onSaved={() => {
            setRevision((n) => n + 1);
            changed();
            void inventory.reload();
          }}
        />
      )}
    </div>
  );
}
