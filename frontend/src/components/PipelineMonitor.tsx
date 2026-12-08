import {
  CheckOutlined,
  ClockCircleOutlined,
  RightOutlined,
} from "@ant-design/icons";
import { Alert, Progress } from "antd";
import { Countdown, Pill, isTerminal, number } from "./ui";
import type { Tone } from "./ui";
import type { HistoryKind, Pipeline, Run, SubdomainRun } from "../types";

const units: Record<string, string> = {
  page: "页",
  pages: "页",
  company: "家",
  companies: "家",
  candidate: "候选",
  candidates: "候选",
  host: "主机",
  hosts: "主机",
  http_request: "请求",
  http_requests: "请求",
  request: "请求",
  root: "个根域",
  row: "条",
  source: "个来源",
  source_execution: "次",
  warning: "条",
  item: "项",
};

const stageStates: Record<string, [string, Tone]> = {
  complete: ["已完成", "success"],
  succeeded: ["已完成", "success"],
  incomplete: ["部分完成", "warning"],
  partial: ["部分完成", "warning"],
  failed: ["失败", "danger"],
  running: ["处理中", "info"],
  draining: ["处理中", "info"],
  cooling: ["冷却等待", "warning"],
  waiting: ["冷却等待", "warning"],
  skipped: ["已跳过", "neutral"],
  pending: ["未开始", "neutral"],
  queued: ["排队中", "neutral"],
  not_started: ["未开始", "neutral"],
  cancelled: ["已取消", "neutral"],
  unknown: ["待核验", "neutral"],
};

const sourceStates: Record<string, string> = {
  complete: "完整", partial: "部分", failed: "失败", skipped: "跳过",
  cancelled: "取消", pending: "待处理", running: "处理中", missing: "未记录",
};

const durationText = (milliseconds: number) => {
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return "0 秒";
  if (milliseconds < 1000) return `${Math.round(milliseconds)} 毫秒`;
  const seconds = Math.round(milliseconds / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return remainder ? `${minutes} 分 ${remainder} 秒` : `${minutes} 分钟`;
};

// Idle/skipped stages must not render a 0% green bar or "0 / 不适用 页".
const IDLE_STAGE_STATES = new Set([
  "skipped",
  "not_started",
  "pending",
  "cancelled",
  "unknown",
]);

export function PipelineMonitor({
  pipeline,
  kind,
  run,
  stale,
}: {
  pipeline?: Pipeline;
  kind: HistoryKind;
  run: Run | SubdomainRun;
  stale: boolean;
}) {
  const details = pipeline?.completeness.details?.flatMap((detail) => {
    const label = `${detail.label} `;
    const unit = units[detail.unit] ?? detail.unit;
    return [
      ...(detail.pending_items ? [`${label}${number(detail.pending_items)} ${unit}待处理`] : []),
      ...(detail.incomplete_items ? [`${label}${number(detail.incomplete_items)} ${unit}${detail.id === "warnings" ? "" : "不完整"}`] : []),
    ];
  }).join(" · ");
  const fallback =
    kind === "collection"
      ? [
          { id: "investment", label: "企业股权穿透" },
          { id: "icp", label: "ICP 备案查询" },
        ]
      : [
          { id: "subdomain_sources", label: "子域名多源采集" },
          { id: "dns", label: "DNS 异步解析" },
          { id: "http", label: "HTTP 存活探测" },
        ];
  const startupFailed = run.status === "failed" && pipeline?.stages.some((stage) => stage.status === "not_started")
    && pipeline.stages.every((stage) => ["not_started", "skipped"].includes(stage.status));
  return (
    <section className="panel pipeline-panel">
      <div className="panel-heading">
        <h2>分阶段流水线</h2>
        <span className="muted">
          {pipeline
            ? `数据截至 ${new Date(pipeline.observed_at).toLocaleTimeString("zh-CN", { hour12: false })}`
            : "阶段指标尚未提供"}
        </span>
      </div>
      {startupFailed && <Alert type="error" showIcon title="任务启动失败，阶段尚未开始"
        description={run.error || "未记录到阶段执行，请检查任务说明和启动条件。"} />}
      <div className="pipeline-stages">
        {pipeline?.stages.length
          ? pipeline.stages.map((stage, index) => {
              const [stateLabel, tone] = stageStates[stage.status] ?? ["待核验", "neutral"];
              const complete = tone === "success";
              const label = complete && stage.total_known && stage.total === 0
                ? "已完成 · 无待处理项"
                : complete && stage.zero > 0 && stage.zero === stage.completed
                  ? "已完成 · 零结果" : stateLabel;
              const active = ["running", "draining"].includes(stage.status);
              const idle = IDLE_STAGE_STATES.has(stage.status);
              const skipped = stage.status === "skipped";
              const percent =
                stage.total_known && stage.total
                  ? Math.min(100, (stage.completed / stage.total) * 100)
                  : undefined;
              const perSecond = [
                "host",
                "hosts",
                "candidate",
                "candidates",
              ].includes(stage.unit);
              const terminalStage =
                isTerminal(run.status) ||
                [
                  "complete",
                  "succeeded",
                  "incomplete",
                  "partial",
                  "failed",
                  "cancelled",
                  "unknown",
                  "not_started",
                  "skipped",
                ].includes(stage.status);
              // A terminal stage should show a duration/status summary, never
              // a frozen (often 0.0) rate that looks like a stalled scan.
              const rate =
                stage.rate_per_sec == null || stale || idle || terminalStage
                  ? null
                  : stage.rate_per_sec * (perSecond ? 1 : 60);
              const incompleteStage =
                tone === "warning" ||
                stage.failed > 0 ||
                ["incomplete", "partial"].includes(stage.status);
              return (
                <div
                  className={`pipeline-stage${active ? " stage-active" : ""}${
                    skipped ? " stage-skipped" : ""
                  }${incompleteStage ? " stage-incomplete" : ""}`}
                  key={stage.id}
                >
                  <div className="stage-title">
                    <span
                      className={`stage-step${complete ? " step-complete" : ""}`}
                    >
                      {complete ? (
                        <CheckOutlined />
                      ) : (
                        String(index + 1).padStart(2, "0")
                      )}
                    </span>
                    <strong>{stage.label}</strong>
                    {index < pipeline.stages.length - 1 && (
                      <RightOutlined className="stage-arrow" />
                    )}
                  </div>
                  {idle ? (
                    skipped ? <p className="stage-idle">已跳过</p> : null
                  ) : (
                    <>
                      <div className="stage-stat">
                        {stage.unit === "root" && <small>已处理</small>}
                        <b>{number(stage.completed)}</b>
                        <span>
                          / {stage.total_known ? number(stage.total)
                            : isTerminal(run.status) ? "总量未确认" : "发现中"}
                        </span>
                        <small>{units[stage.unit] ?? stage.unit}</small>
                      </div>
                      {stage.source_counts && Object.keys(stage.source_counts).length > 0 && (
                        <p className="muted stage-wait">
                          来源执行（根域 × 来源）：{Object.entries(sourceStates)
                            .filter(([state]) => stage.source_counts?.[state])
                            .map(([state, label]) => `${label} ${number(stage.source_counts?.[state])}`)
                            .join(" · ")}
                        </p>
                      )}
                      <Progress
                        percent={percent ?? 0}
                        showInfo={false}
                        size="small"
                        strokeColor={incompleteStage ? "#D97706" : undefined}
                        status={stage.status === "failed" ? "exception" : "normal"}
                      />
                    </>
                  )}
                  <div className="stage-footer">
                    <Pill tone={tone} pulse={active && !stale && !isTerminal(run.status)}>
                      {label}
                    </Pill>
                    <span className="numeric">
                      {rate == null
                        ? terminalStage && !idle
                          ? stage.elapsed_ms
                            ? `用时 ${durationText(stage.elapsed_ms)}`
                            : "阶段已结束"
                          : idle
                            ? ""
                            : "速率待更新"
                        : `${rate.toFixed(rate < 10 ? 1 : 0)} ${units[stage.unit] ?? stage.unit}/${perSecond ? "秒" : "分"}`}
                    </span>
                  </div>
                  {stage.retry_at ? (
                    <div className="stage-cooldown">
                      <Countdown until={stage.retry_at} />
                    </div>
                  ) : stage.wait_reason ? (
                    <p className="muted stage-wait">
                      <ClockCircleOutlined /> {stage.wait_reason}
                    </p>
                  ) : null}
                </div>
              );
            })
          : fallback.map((stage, index) => (
              <div className="pipeline-stage" key={stage.id}>
                <div className="stage-title">
                  <span className="stage-step">0{index + 1}</span>
                  <strong>{stage.label}</strong>
                </div>
                <p className="muted">阶段明细尚未提供</p>
                <Pill>
                  {run.status === "running" ? "等待统计" : "以任务状态为准"}
                </Pill>
              </div>
            ))}
      </div>
      <div className="pipeline-footnote">
        <span>
          {isTerminal(run.status)
            ? pipeline?.completeness.complete
              ? "完整性核对通过"
              : pipeline
                ? `已结束 · ${details || "完整性未通过，详见任务记录"}`
                : "已结束 · 完整性快照尚未提供"
            : `完整性核对中 · ${details || "以最终快照与备案 total 核对为准"}`}
        </span>
        {pipeline?.pool && (
          <span>
            全池就绪 <b>{pipeline.pool.healthy}</b> · 活跃工作入口{" "}
            <b>{pipeline.pool.active_lanes}</b>
          </span>
        )}
      </div>
    </section>
  );
}
