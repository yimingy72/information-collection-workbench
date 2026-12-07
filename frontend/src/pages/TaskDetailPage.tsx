import { useState } from "react";
import { App, Button, Popconfirm, Skeleton, Space, Typography } from "antd";
import {
  ArrowLeftOutlined,
  DownloadOutlined,
  StopOutlined,
} from "@ant-design/icons";
import {
  cancelCollectionRun,
  cancelSubdomainRun,
  getAllSubdomainResults,
  getQuery,
  getSubdomainRun,
} from "../api";
import { CollectionResults } from "../components/CollectionResults";
import { SubdomainResultPanel } from "../components/SubdomainResults";
import { PipelineMonitor } from "../components/PipelineMonitor";
import {
  CopyCell,
  LoadError,
  PageHeading,
  Pill,
  TaskStatus,
  errorText,
  isTerminal,
} from "../components/ui";
import { exportQuery, exportSubdomains } from "../export";
import { formatDate, formatDuration } from "../formatters";
import { useTaskStream } from "../hooks/useTaskStream";
import type { HistoryKind, Run, SubdomainRun } from "../types";
import type { ScanSeed } from "../components/NewScanDrawer";

export default function TaskDetailPage({
  kind,
  id,
  onNavigate,
  onNewScan,
}: {
  kind: HistoryKind;
  id: string;
  onNavigate: (path: string) => void;
  onNewScan: (seed: ScanSeed) => void;
}) {
  const { message } = App.useApp();
  const stream = useTaskStream(kind, id);
  const [busy, setBusy] = useState(false);
  const { run, query, results, pipeline, connection, error } = stream;
  const ended = run && isTerminal(run.status);
  const retryOf =
    kind === "collection" ? (run as Run | undefined)?.icp_retry_of : undefined;
  const exportAll = async () => {
    setBusy(true);
    try {
      if (kind === "collection") exportQuery(await getQuery(id));
      else {
        const [next, all] = await Promise.all([
          getSubdomainRun(id),
          getAllSubdomainResults(id),
        ]);
        exportSubdomains(next, all.items);
      }
      message.success("完整 Excel 已导出");
    } catch (error) {
      message.error(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  const cancel = async () => {
    setBusy(true);
    try {
      if (kind === "collection") await cancelCollectionRun(id);
      else await cancelSubdomainRun(id);
      stream.reload();
      message.success("已停止，已获取的结果全部保留");
    } catch (error) {
      message.error(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="page detail-page">
      <div className="detail-back">
        <Button
          type="text"
          size="small"
          icon={<ArrowLeftOutlined />}
          onClick={() =>
            onNavigate(sessionStorage.getItem("tasks-return") ?? "tasks")
          }
        >
          返回任务列表
        </Button>
        {retryOf && <a href={`#tasks/collection/${retryOf}`}>返回原任务 →</a>}
      </div>
      <PageHeading
        eyebrow={
          kind === "collection"
            ? "ENTERPRISE → ICP SCAN"
            : "SUBDOMAIN INTELLIGENCE SCAN"
        }
        title={
          run
            ? kind === "collection"
              ? (run as Run).keyword
              : (run as SubdomainRun).title ||
                (run as SubdomainRun).domains.join("、")
            : "正在加载扫描"
        }
        description={
          run && (
            <span className="detail-meta">
              <TaskStatus status={run.status} />
              <Pill
                tone={
                  connection === "live"
                    ? "success"
                    : connection === "reconnecting"
                      ? "warning"
                      : "neutral"
                }
                pulse={connection === "live"}
              >
                {connection === "live"
                  ? "实时同步"
                  : connection === "ended"
                    ? "已结束"
                    : connection === "reconnecting"
                      ? "重连中"
                      : "连接中"}
              </Pill>
              <span>
                耗时{" "}
                {pipeline
                  ? `${Math.round(pipeline.elapsed_ms / 1000)} 秒`
                  : formatDuration(run.started_at, run.finished_at)}
              </span>
              <span>{formatDate(run.created_at)}</span>
            </span>
          )
        }
        actions={
          <Space>
            {run && !ended && (
              <Popconfirm
                title="停止当前扫描？"
                description="已经获取的结果会保留。"
                onConfirm={cancel}
              >
                <Button icon={<StopOutlined />} disabled={busy}>
                  停止扫描
                </Button>
              </Popconfirm>
            )}
            <Button
              icon={<DownloadOutlined />}
              loading={busy}
              disabled={!run}
              onClick={() => void exportAll()}
            >
              导出完整 Excel
            </Button>
          </Space>
        }
      />
      {error && <LoadError message={error} retry={stream.reload} />}
      {!run && !error && <Skeleton active paragraph={{ rows: 10 }} />}
      {run && (
        <>
          <div className="detail-id">
            <span>任务 ID</span>
            <CopyCell value={id} mono />
            {retryOf && <Pill tone="info">备案补查任务</Pill>}
          </div>
          {run.error && (
            <div className="task-issue">
              <Pill tone="warning">任务说明</Pill>
              <Typography.Paragraph key={id} style={{ marginBottom: 0 }} ellipsis={{
                rows: 2,
                expandable: "collapsible",
                symbol: (expanded) => expanded ? "收起" : "展开全部",
              }}>
                {run.error}
              </Typography.Paragraph>
            </div>
          )}
          <PipelineMonitor
            pipeline={pipeline}
            kind={kind}
            run={run}
            stale={connection === "reconnecting"}
          />
          {kind === "collection" && query ? (
            <CollectionResults
              query={query}
              onNewScan={onNewScan}
              onRetry={(next) => onNavigate(`tasks/collection/${next.id}`)}
            />
          ) : kind === "subdomain" ? (
            <SubdomainResultPanel
              run={run as SubdomainRun}
              streamed={results}
            />
          ) : null}
          {!!query?.source_errors.length && (
            <div className="source-errors">
              <Pill tone="warning">来源说明</Pill>
              {query.source_errors.map((value, index) => (
                <p key={index}>{value}</p>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
