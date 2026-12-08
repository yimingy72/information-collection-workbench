import { useMemo, useState } from "react";
import { App, Button, Popconfirm, Skeleton, Space } from "antd";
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
  number,
  safeStorage,
} from "../components/ui";
import {
  exportPlan,
  exportQuery,
  exportSubdomains,
  type ExportMode,
} from "../export";
import {
  formatDate,
  formatDuration,
  formatPercent,
  providerLabel,
} from "../formatters";
import { useTaskStream } from "../hooks/useTaskStream";
import type { HistoryKind, Run, SubdomainRun } from "../types";
import type { ScanSeed } from "../components/NewScanDrawer";

const dictionaryLabel: Record<string, string> = {
  small: "小型",
  medium: "中型",
  large: "大型",
};

/**
 * Backend worker errors are useful for operators but leak environment keys to
 * end users. Map the known internal identifiers to an actionable sentence and
 * keep the original text behind an explicit disclosure.
 */
export function humanizeTaskNote(value: string) {
  if (value.includes("SUBDOMAIN_CREDENTIALS_KEY"))
    return "子域名凭据未配置：请联系管理员为 API 与 worker 配置相同的主密钥，然后重新创建扫描任务。";
  if (value.includes("HUNTER_EGRESS_MODE"))
    return "Hunter 出口模式与当前部署不一致，请联系管理员检查服务端配置。";
  return value;
}

export function dedupeTaskNotes(
  runError?: string | null,
  sourceErrors?: string[],
) {
  const primary = runError?.trim();
  const extra = (sourceErrors ?? [])
    .map((value) => value.trim())
    .filter((value) => value && (!primary || !primary.includes(value)));
  return [
    ...new Set(
      [primary, ...extra].filter((value): value is string => !!value),
    ),
  ];
}

function RecipeChips({
  run,
  kind,
}: {
  run: Run | SubdomainRun;
  kind: HistoryKind;
}) {
  if (kind === "collection") {
    const value = run as Run;
    const providers = value.providers?.length
      ? value.providers
      : value.provider
        ? [value.provider]
        : [];
    return (
      <div className="recipe-chips" aria-label="扫描配方">
        <span className="recipe-chip">深度 {value.depth} 层</span>
        <span className="recipe-chip">
          持股 ≥{formatPercent(value.holding_percent)}
        </span>
        {providers.map((provider) => (
          <span className="recipe-chip" key={provider}>
            {providerLabel(provider)}
          </span>
        ))}
        <span className="recipe-chip">
          {value.include_branches ? "含分支机构" : "不含分支机构"}
        </span>
        <span className="recipe-chip">
          ICP 缓存 {number(value.icp_cache_hits)} / 实时{" "}
          {number(value.icp_live_queries)}
        </span>
      </div>
    );
  }
  const value = run as SubdomainRun;
  return (
    <div className="recipe-chips" aria-label="扫描配方">
      <span className="recipe-chip">根域 {value.domains.length} 个</span>
      <span className="recipe-chip">
        被动源 {value.options.passive ? "开启" : "关闭"}
      </span>
      <span className="recipe-chip">
        DNS 字典{" "}
        {value.options.brute_force
          ? dictionaryLabel[value.options.dictionary ?? "small"] ?? "开启"
          : "关闭"}
      </span>
      <span className="recipe-chip">
        变体衍生 {value.options.deep_scan ? "开启" : "关闭"}
      </span>
      <span className="recipe-chip">
        HTTP 探测 {value.options.http_probe ? "开启" : "关闭"}
      </span>
      <span className="recipe-chip">
        站点元数据 {value.options.checks === "web_metadata" ? "开启" : "关闭"}
      </span>
    </div>
  );
}

function TaskNotes({ values }: { values: string[] }) {
  const [open, setOpen] = useState(false);
  const notes = useMemo(
    () =>
      values.map((text) => ({ text, human: humanizeTaskNote(text) })),
    [values],
  );
  if (!notes.length) return null;
  const hasRaw = notes.some((note) => note.human !== note.text);
  return (
    <div className="task-issue">
      <Pill tone="warning">任务说明与来源</Pill>
      <div className="task-issue-body">
        {notes.map((note, index) => (
          <p key={index}>{note.human}</p>
        ))}
        {hasRaw && (
          <button
            className="text-link"
            onClick={() => setOpen((value) => !value)}
          >
            {open ? "收起技术原文" : "查看技术原文"}
          </button>
        )}
        {open && (
          <pre className="task-raw">{notes.map((note) => note.text).join("\n\n")}</pre>
        )}
      </div>
    </div>
  );
}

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
  const ended = !!run && isTerminal(run.status);
  const plan = exportPlan(run?.status ?? "queued");
  const retryOf =
    kind === "collection" ? (run as Run | undefined)?.icp_retry_of : undefined;
  const pipelineAge = pipeline
    ? Date.now() - Date.parse(pipeline.observed_at)
    : 0;
  const stale =
    connection === "reconnecting" ||
    (!!run && !ended && pipelineAge > 15000);
  const notes = useMemo(
    () => dedupeTaskNotes(run?.error, query?.source_errors),
    [run?.error, query?.source_errors],
  );
  const exportAll = async (mode: ExportMode, success: string) => {
    setBusy(true);
    try {
      const options = {
        partial: mode !== "complete",
        status: run?.status,
        mode,
      };
      if (kind === "collection") exportQuery(await getQuery(id), options);
      else {
        const [next, all] = await Promise.all([
          getSubdomainRun(id),
          getAllSubdomainResults(id, { allowPartial: mode !== "complete" }),
        ]);
        exportSubdomains(next, all.items, options);
      }
      message.success(success);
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
            onNavigate(safeStorage.getSession("tasks-return") ?? "tasks")
          }
        >
          返回任务列表
        </Button>
        {retryOf && <a href={`#tasks/collection/${retryOf}`}>返回原任务 →</a>}
      </div>
      <PageHeading
        title={
          run
            ? kind === "collection"
              ? (run as Run).keyword
              : (run as SubdomainRun).title ||
                (run as SubdomainRun).domains.join("、")
            : error
              ? "无法加载任务"
              : "正在加载扫描"
        }
        description={
          run && (
            <div className="detail-description">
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
                  耗时 {formatDuration(run.started_at, run.finished_at)}
                </span>
                <span>{formatDate(run.created_at)}</span>
              </span>
              <RecipeChips run={run} kind={kind} />
            </div>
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
              onClick={() => void exportAll(plan.mode, plan.success)}
            >
              {plan.label}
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
          <TaskNotes values={notes} />
          <PipelineMonitor
            pipeline={pipeline}
            kind={kind}
            run={run}
            stale={stale}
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
        </>
      )}
    </div>
  );
}
