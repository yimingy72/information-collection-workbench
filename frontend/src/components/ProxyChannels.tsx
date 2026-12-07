import { useEffect, useState } from "react";
import { App, Button, Progress, Space, Switch } from "antd";
import { CloudDownloadOutlined, ReloadOutlined } from "@ant-design/icons";
import {
  getProxySourceRun,
  getProxySources,
  refreshProxySources,
  updateProxySource,
} from "../api";
import { LoadError, Pill, errorText, isTerminal, number } from "./ui";
import { formatDate } from "../formatters";
import { useResource } from "../hooks/useResource";
import type { ProxySourceRun } from "../types";

export function ProxyChannels({
  onHealthChange,
}: {
  onHealthChange: () => void;
}) {
  const { message } = App.useApp();
  const resource = useResource(getProxySources);
  const [busy, setBusy] = useState<string>();
  const [run, setRun] = useState<ProxySourceRun>();
  const [runError, setRunError] = useState<string>();
  const runId = run?.run_id ?? run?.id;
  const running =
    !!run &&
    !isTerminal(run.status) &&
    !["completed", "complete"].includes(run.status);
  useEffect(() => {
    if (!runId || !running) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const update = async () => {
      try {
        const snapshot = await getProxySourceRun(runId);
        if (!active) return;
        setRun(snapshot);
        setRunError(undefined);
        if (
          isTerminal(snapshot.status) ||
          ["completed", "complete"].includes(snapshot.status)
        ) {
          void resource.reload();
          onHealthChange();
        } else timer = setTimeout(update, 2000);
      } catch (error) {
        if (active) {
          setRunError(errorText(error));
          timer = setTimeout(update, 5000);
        }
      }
    };
    void update();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [runId, running]);
  const refresh = async (id?: string) => {
    setBusy(id ?? "all");
    try {
      setRun(await refreshProxySources(id));
      message.success("已启动后台采集与两级测活");
      void resource.reload();
    } catch (error) {
      message.error(errorText(error));
    } finally {
      setBusy(undefined);
    }
  };
  const sources = (resource.data?.items ?? []).filter(
    (source) => source.kind === "public_list",
  );
  return (
    <>
      <div className="channels-intro">
        <div>
          <h2>精选公开渠道，先测活，再入池</h2>
          <p>协议握手初筛 → 严格 TLS 与双目标 HTTPS 验证 → 能力分池</p>
        </div>
        <Button
          type="primary"
          icon={<CloudDownloadOutlined />}
          loading={busy === "all" || running}
          disabled={!sources.some((source) => source.enabled)}
          onClick={() => void refresh()}
        >
          一键全渠道采集与两级极速测活
        </Button>
      </div>
      {run && (
        <div className="harvest-banner">
          <Pill tone={running ? "info" : "success"} pulse={running}>
            {running ? "采集测活进行中" : "采集作业已结束"}
          </Pill>
          <span>
            已获取 <b>{number(run.fetched)}</b> · 握手通过{" "}
            <b>{number(run.stage1_ok)}</b> · TLS 通过{" "}
            <b>{number(run.tls_ok)}</b> · 新增 <b>{number(run.added)}</b>
            {run.rejected != null && <> · 未通过 <b>{number(run.rejected)}</b></>}
          </span>
          <small>{run.phase ?? run.message}</small>
          {runError && <span className="field-error">{runError}</span>}
        </div>
      )}
      {resource.error && (
        <LoadError
          message={resource.error}
          retry={() => void resource.reload()}
        />
      )}
      <div className="channels-table-heading">
        <span>渠道 / 协议</span>
        <span>入池存活率</span>
        <span>P50 延迟</span>
        <span>最近采集</span>
        <span>启用 / 操作</span>
      </div>
      {sources.map((source) => (
        <div className="channel-row" key={source.id}>
          <div className="channel-identity">
            <div>
              <strong>{source.label}</strong>
              <span className={`tier-badge tier-${source.tier.toLowerCase()}`}>
                {source.tier === "A" ? "A级优选" : "B级保留"}
              </span>
            </div>
            <p>
              {source.protocols.map((protocol) => (
                <span className="soft-label mono" key={protocol}>
                  {protocol.toUpperCase()}
                </span>
              ))}
              <span className="muted">
                每 {Math.round(source.refresh_seconds / 60)} 分钟
              </span>
            </p>
            {source.last_error && (
              <small className="field-error">{source.last_error}</small>
            )}
          </div>
          <div className="channel-survival">
            <strong className="numeric">
              {source.stats
                ? `${(source.stats.survival_rate * 100).toFixed(1)}%`
                : "未检测"}
            </strong>
            <Progress
              percent={(source.stats?.survival_rate ?? 0) * 100}
              strokeWidth={4}
              showInfo={false}
            />
            <small className="muted numeric">
              {number(source.stats?.tls_ok)} / {number(source.stats?.unique)}{" "}
              通过 TLS
            </small>
          </div>
          <span className="mono secondary">
            {number(source.stats?.p50_ms)}
            <small> ms</small>
          </span>
          <span className="secondary numeric">
            {formatDate(source.last_run_at).slice(5, 16)}
          </span>
          <Space size={16}>
            <Switch
              size="small"
              checked={source.enabled}
              aria-label={`启用渠道 ${source.label}`}
              disabled={!!busy || running}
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
            <Button
              size="small"
              icon={<ReloadOutlined />}
              loading={busy === source.id || source.running}
              disabled={!!busy || running || !source.enabled}
              onClick={() => void refresh(source.id)}
            >
              刷新
            </Button>
          </Space>
        </div>
      ))}
      {!sources.length && !resource.loading && (
        <p className="directory-empty muted">
          公开渠道目录尚未提供，请重试加载。
        </p>
      )}
      <div className="directory-footnote">
        <span>
          实测数据来自最近一次采集；公开来源不代表可用，只有检测通过才参与业务。
        </span>
        <Button
          type="text"
          size="small"
          onClick={() => void resource.reload()}
          loading={resource.loading}
        >
          刷新目录
        </Button>
      </div>
    </>
  );
}
