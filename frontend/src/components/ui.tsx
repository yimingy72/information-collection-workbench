import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { App, Button, Empty, Tooltip } from "antd";
import { CopyOutlined, ReloadOutlined } from "@ant-design/icons";
import type { ProxyHealth } from "../types";

export type Tone = "success" | "info" | "warning" | "danger" | "neutral";

export const isTerminal = (status: string) =>
  ["succeeded", "partial", "failed", "cancelled"].includes(status);
export const number = (value?: number | null) =>
  value == null ? "—" : new Intl.NumberFormat("zh-CN").format(value);
export const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "操作失败，请重试";
export const taskPath = (kind: string, id: string) => `tasks/${kind}/${id}`;

export function Pill({
  children,
  tone = "neutral",
  pulse = false,
}: {
  children: ReactNode;
  tone?: Tone;
  pulse?: boolean;
}) {
  return (
    <span className={`pill pill-${tone}`}>
      <span className={`pill-dot${pulse ? " pulse" : ""}`} />
      {children}
    </span>
  );
}

export function TaskStatus({ status }: { status: string }) {
  const states: Record<string, [string, Tone]> = {
    queued: ["排队中", "neutral"],
    running: ["运行中", "info"],
    succeeded: ["已完成", "success"],
    partial: ["部分完成", "warning"],
    failed: ["失败", "danger"],
    cancelled: ["已取消", "neutral"],
  };
  const [label, tone] = states[status] ?? [status, "neutral"];
  return (
    <Pill tone={tone} pulse={status === "running"}>
      {label}
    </Pill>
  );
}

export function PageHeading({
  eyebrow,
  title,
  description,
  actions,
}: {
  eyebrow?: string;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="page-heading">
      <div className="heading-copy">
        {eyebrow && <div className="eyebrow">{eyebrow}</div>}
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      {actions && <div className="heading-actions">{actions}</div>}
    </div>
  );
}

export function Panel({
  title,
  extra,
  children,
  className = "",
}: {
  title?: ReactNode;
  extra?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`panel ${className}`}>
      {title && (
        <div className="panel-heading">
          <h2>{title}</h2>
          {extra}
        </div>
      )}
      {children}
    </section>
  );
}

export function CopyCell({
  value,
  displayValue,
  mono = false,
}: {
  value?: string | null;
  displayValue?: string;
  mono?: boolean;
}) {
  const { message } = App.useApp();
  return (
    <span className={`copy-cell${mono ? " mono" : ""}`}>
      <Tooltip title={value}>
        <span className="copy-value">{displayValue ?? value ?? "—"}</span>
      </Tooltip>
      {value && (
        <Button
          className="copy-button"
          type="text"
          size="small"
          icon={<CopyOutlined />}
          aria-label={`复制 ${value}`}
          onClick={async (event) => {
            event.stopPropagation();
            try {
              await navigator.clipboard.writeText(value);
              message.success("已复制");
            } catch {
              message.error("复制失败，请手动选中复制");
            }
          }}
        />
      )}
    </span>
  );
}

export function LoadError({
  message,
  retry,
}: {
  message: string;
  retry: () => void;
}) {
  return (
    <div className="load-error" role="alert">
      <div>
        <strong>暂时无法加载</strong>
        <p>{message}</p>
      </div>
      <Button icon={<ReloadOutlined />} onClick={retry}>
        重试
      </Button>
    </div>
  );
}

export function Blank({ description = "暂无数据" }: { description?: string }) {
  return (
    <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={description} />
  );
}

export function Countdown({ until }: { until: string }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [until]);
  const seconds = Math.max(0, Math.ceil((Date.parse(until) - now) / 1000));
  return seconds > 0 ? (
    <Pill tone="warning">共享冷却 · {seconds} 秒</Pill>
  ) : null;
}

export function HealthBar({
  health,
  compact = false,
}: {
  health?: ProxyHealth;
  compact?: boolean;
}) {
  if (!health) return <p className="muted">代理健康数据加载中</p>;
  const pieces: [string, number, string][] = [
    ["健康", health.ready, "success"],
    ["冷却", health.cooling, "warning"],
    ["探测", health.probing, "info"],
    ["失效", health.dead, "danger"],
    ["停用", health.disabled, "neutral"],
  ];
  return (
    <div className={`health-summary${compact ? " health-compact" : ""}`}>
      <div className="health-total">
        <span>可用代理</span>
        <strong>
          {number(health.ready)}
          <small> / {number(health.total)}</small>
        </strong>
      </div>
      <div className="health-bar" aria-label="代理健康比例">
        {pieces.map(
          ([label, count, tone]) =>
            count > 0 && (
              <span
                key={label}
                className={`health-${tone}`}
                style={{ flex: count }}
                title={`${label} ${count}`}
              />
            ),
        )}
      </div>
      <div className="health-legend">
        {pieces.map(([label, count, tone]) => (
          <span key={label}>
            <i className={`health-${tone}`} />
            {label}
            <b>{number(count)}</b>
          </span>
        ))}
      </div>
      <div className="health-regions">
        <span>
          国内可用 <b>{number(health.cn_ready)}</b>
        </span>
        <span>
          全局可用 <b>{number(health.global_ready)}</b>
        </span>
      </div>
      {health.global_cooldown_until && (
        <Countdown until={health.global_cooldown_until} />
      )}
    </div>
  );
}
