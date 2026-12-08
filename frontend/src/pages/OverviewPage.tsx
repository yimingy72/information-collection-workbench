import { useState } from "react";
import {
  ArrowRightOutlined,
  CheckOutlined,
  ClockCircleOutlined,
  GlobalOutlined,
  RadarChartOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
} from "@ant-design/icons";
import { Alert, Button, Input, Progress, Segmented, Skeleton } from "antd";
import type { ScanSeed } from "../components/NewScanDrawer";
import { getSettings } from "../api";
import {
  Blank,
  HealthBar,
  LoadError,
  PageHeading,
  Panel,
  Pill,
  TaskStatus,
  number,
  taskPath,
} from "../components/ui";
import { formatDate, formatDuration } from "../formatters";
import { useResource } from "../hooks/useResource";
import type { Overview } from "../types";

const phaseLabel: Record<string, string> = {
  investment: "企业股权穿透",
  investment_retry: "股权补查",
  icp: "ICP 备案查询",
  collecting: "多源采集",
  resolving: "DNS 解析",
  probing: "HTTP 存活探测",
  queued: "排队等待",
  completed: "已完成",
  scanning: "扫描中",
  persisting: "结果落库",
};

const phaseText = (phase?: string) =>
  (phase && phaseLabel[phase]) || "阶段未知";

export function OverviewPage({
  resource,
  onNavigate,
  onNewScan,
}: {
  resource: ReturnType<typeof useResource<Overview>>;
  onNavigate: (path: string) => void;
  onNewScan: (seed: ScanSeed) => void;
}) {
  const { data, loading, error, reload } = resource;
  const settings = useResource(getSettings);
  const [kind, setKind] = useState<"collection" | "subdomain">("collection");
  const [target, setTarget] = useState("");
  const ready = (data?.proxies.ready ?? 0) > 0;
  const readyCount = data?.proxies.ready ?? 0;
  const notice = settings.data?.proxy_pool_notice;
  return (
    <div className="page overview-page">
      <PageHeading
        eyebrow="WORKSPACE OVERVIEW"
        title="从线索，到清晰的资产全貌"
        description="发起情报扫描，跟踪每个阶段，让发现有据可循。"
        actions={
          <Button
            type="text"
            icon={<ReloadOutlined />}
            loading={loading}
            onClick={() => void reload()}
          >
            刷新概况
          </Button>
        }
      />
      {error && <LoadError message={error} retry={() => void reload()} />}
      <section className="panel quick-launch">
        <div className="quick-launch-heading">
          <span>
            <RadarChartOutlined /> 快速发起扫描
          </span>
          <Pill tone={ready ? "success" : "warning"}>
            {ready ? `${data?.proxies.ready} 个代理就绪` : "等待代理就绪"}
          </Pill>
        </div>
        <form
          className="quick-launch-form"
          onSubmit={(event) => {
            event.preventDefault();
            onNewScan({ kind, target });
          }}
        >
          <Segmented
            options={[
              { label: "企业股权 → ICP", value: "collection" },
              { label: "子域名收集", value: "subdomain" },
            ]}
            value={kind}
            onChange={(value) => setKind(value as typeof kind)}
          />
          <Input
            size="large"
            aria-label="扫描目标"
            value={target}
            onChange={(event) => setTarget(event.target.value)}
            prefix={
              kind === "collection" ? (
                <SafetyCertificateOutlined />
              ) : (
                <GlobalOutlined />
              )
            }
            placeholder={
              kind === "collection"
                ? "输入企业全称，发现投资关系与备案域名"
                : "输入已授权根域名，如 example.com"
            }
          />
          <Button
            type="primary"
            size="large"
            htmlType="submit"
            icon={<ArrowRightOutlined />}
          >
            开始扫描
          </Button>
        </form>
        <div className="quick-hint">
          按 Enter 配置扫描参数 <span>·</span> 仅对已授权目标执行非破坏性查询
        </div>
      </section>
      <div className="metric-strip">
        <button onClick={() => onNavigate("tasks?status=running")}>
          <span>进行中的扫描</span>
          <strong>
            {number(data?.runs.running)}
            <small> / {number(data?.runs.queued)} 排队</small>
          </strong>
          <em>
            <i className="live-dot" /> 实时追踪作业进度
          </em>
        </button>
        <button onClick={() => onNavigate("tasks?status=succeeded&range=today")}>
          <span>今日完成</span>
          <strong>
            {number(data?.runs.succeeded_today)}
            <small> 个任务</small>
          </strong>
          <em>另有 {number(data?.runs.partial_today)} 个部分完成</em>
        </button>
        <button onClick={() => onNavigate("tasks")}>
          <span>累计核验 / 发现</span>
          <strong>
            {number(data?.runs.total_companies_verified)}
            <small> 家企业</small>
          </strong>
          <em>
            {number(data?.runs.total_subdomains_discovered)} 个 DNS 有效子域名
          </em>
        </button>
        <button onClick={() => onNavigate("proxies")}>
          <span>可用出口 / 总代理</span>
          <strong>
            {number(data?.proxies.ready)}
            <small> / {number(data?.proxies.total)}</small>
          </strong>
          <em>
            国内 {number(data?.proxies.cn_ready)} · 全局{" "}
            {number(data?.proxies.global_ready)}
          </em>
        </button>
      </div>
      {data?.degraded && (
        <p className="muted">
          统计服务暂不可用，已展示基础数据；历史任务与代理信息仍可查看。
        </p>
      )}
      <div className="overview-columns">
        <div className="overview-primary">
          <Panel
            title={
              <>
                <span className="live-dot" /> 活跃扫描
              </>
            }
            extra={
              <a href="#tasks?status=running">
                查看全部 <ArrowRightOutlined />
              </a>
            }
          >
            {loading && !data ? (
              <Skeleton active />
            ) : !data?.active_runs.length ? (
              <Blank description="暂无活跃扫描，创建一个任务开始探索" />
            ) : (
              data.active_runs.map((run) => (
                <button
                  className="active-run"
                  key={run.id}
                  onClick={() => onNavigate(taskPath(run.kind, run.id))}
                >
                  <div className="run-symbol">
                    {run.kind === "collection" ? (
                      <SafetyCertificateOutlined />
                    ) : (
                      <GlobalOutlined />
                    )}
                  </div>
                  <div className="active-run-body">
                    <div className="active-run-title">
                      <strong>{run.title}</strong>
                      <TaskStatus status={run.status} />
                    </div>
                    <div className="active-run-meta">
                      <span>{phaseText(run.phase)}</span>
                      <span className="numeric">
                        {run.rate_per_min == null
                          ? "速率统计中"
                          : `${Math.round(run.rate_per_min)} ${run.kind === "collection" ? "家" : "根域"}/分`}
                      </span>
                      <span>
                        <ClockCircleOutlined />{" "}
                        {formatDuration(run.started_at)}
                      </span>
                    </div>
                    {run.total == null ? (
                      <div className="run-progress run-progress-unknown">
                        <span className="live-dot" />
                        <span>
                          已完成 {number(run.progress)}{" "}
                          {run.kind === "collection" ? "家企业" : "个根域"}{" "}
                          · 总量随发现增长
                        </span>
                      </div>
                    ) : (
                      <div className="run-progress">
                        <Progress
                          percent={Math.min(
                            100,
                            Math.round((run.progress / run.total) * 100),
                          )}
                          showInfo={false}
                          strokeWidth={4}
                        />
                        <span>
                          {number(run.progress)} / {number(run.total)}
                        </span>
                      </div>
                    )}
                  </div>
                  <ArrowRightOutlined className="muted" />
                </button>
              ))
            )}
          </Panel>
          <Panel
            title="最近扫描记录"
            extra={
              <a href="#tasks">
                任务中心 <ArrowRightOutlined />
              </a>
            }
          >
            <div className="recent-header">
              <span>扫描目标</span>
              <span>状态</span>
              <span>耗时</span>
              <span>创建时间</span>
            </div>
            {data?.recent_runs.length ? (
              data.recent_runs.slice(0, 5).map((run) => (
                <button
                  className="recent-row"
                  key={run.id}
                  onClick={() => onNavigate(taskPath(run.kind, run.id))}
                >
                  <span className="recent-target">
                    <span className="recent-icon">
                      {run.kind === "collection" ? (
                        <SafetyCertificateOutlined />
                      ) : (
                        <GlobalOutlined />
                      )}
                    </span>
                    <span>
                      <strong>{run.title}</strong>
                      <small>
                        {run.kind === "collection"
                          ? "企业股权 → ICP"
                          : "子域名收集"}
                      </small>
                    </span>
                  </span>
                  <TaskStatus status={run.status} />
                  <span className="numeric muted">
                    {formatDuration(run.started_at, run.finished_at)}
                  </span>
                  <span
                    className="numeric muted"
                    title={formatDate(run.created_at)}
                  >
                    {formatDate(run.created_at).slice(5, 16)}
                  </span>
                </button>
              ))
            ) : (
              <Blank description="首次扫描完成后，记录将显示在这里" />
            )}
          </Panel>
        </div>
        <aside className="overview-secondary">
          <Panel
            title="代理池健康"
            extra={
              <a href="#proxies" aria-label="查看代理池">
                <ArrowRightOutlined />
              </a>
            }
          >
            <HealthBar health={data?.proxies} />
            {notice && (
              <Alert
                className="health-notice"
                type="warning"
                showIcon
                title="代理池状态"
                description={notice}
                action={
                  <Button size="small" href="#proxies">
                    前往代理池
                  </Button>
                }
              />
            )}
            <div className="panel-footnote">
              {data?.proxies.last_probe_at
                ? `最近探测 ${formatDate(data.proxies.last_probe_at).slice(11, 19)}`
                : "尚未探测"}
              <span>业务 HTTP 走代理池 · Hunter 出口按服务端配置</span>
            </div>
          </Panel>
          <Panel title="开始你的情报工作流" className="guide-panel">
            <ol className="guide-list">
              <li className={ready ? "guide-complete" : undefined}>
                <span>{ready ? <CheckOutlined /> : "01"}</span>
                <div>
                  <a href="#proxies">
                    {ready ? "代理已就绪" : "准备可用代理"}{" "}
                    <ArrowRightOutlined />
                  </a>
                  <p>
                    {ready
                      ? `已就绪（${readyCount} 个可用）`
                      : "添加入口并检测，通过后即可发起查询。"}
                  </p>
                </div>
              </li>
              <li>
                <span>02</span>
                <div>
                  <a href="#subdomain-sources">
                    连接情报数据源 <ArrowRightOutlined />
                  </a>
                  <p>免密源开箱可用，密钥源按需配置。</p>
                </div>
              </li>
              <li>
                <span>03</span>
                <div>
                  <button onClick={() => onNewScan({ kind: "collection" })}>
                    从企业开始扫描 <ArrowRightOutlined />
                  </button>
                  <p>从股权关系到备案，再到子域名资产。</p>
                </div>
              </li>
            </ol>
          </Panel>
        </aside>
      </div>
      <div className="data-timestamp">
        数据截至 {data ? formatDate(data.server_time) : "加载中"} · 每 15 秒更新
      </div>
    </div>
  );
}
