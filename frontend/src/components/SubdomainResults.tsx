import { useState } from "react";
import {
  Button,
  Descriptions,
  Input,
  Popover,
  Segmented,
  Select,
  Table,
  Tabs,
  Tooltip,
} from "antd";
import type { TableProps } from "antd";
import { ExportOutlined, SearchOutlined } from "@ant-design/icons";
import {
  getSourceCatalog,
  getSourceExecutions,
  getSubdomainResults,
} from "../api";
import { CopyCell, LoadError, Pill, isTerminal, number } from "./ui";
import { TableFrame } from "./TableFrame";
import { useDebounce, useResource } from "../hooks/useResource";
import type {
  SourceExecution,
  SubdomainResult,
  SubdomainResults as ResultData,
  SubdomainResultView,
  SubdomainRun,
} from "../types";

const skipReasonLabels: Record<string, string> = {
  not_configured: "未配置密钥",
  missing_key: "缺少 API Key",
  missing_credentials: "缺少凭证",
  proxy_unavailable: "无可用代理",
  disabled: "已停用",
  retired: "已退役",
  quota_exhausted: "额度不足",
};

export const skipReasonLabel = (reason: string) =>
  skipReasonLabels[reason] ?? (reason || "未说明原因");

export const describeSkippedSources = (run: SubdomainRun) =>
  (run.skipped_sources ?? []).map((item) => ({
    sourceId: item.source_id,
    reason: skipReasonLabel(item.reason),
  }));

const warningLabels: Record<string, string> = {
  root_domain: "根域名",
  source_id: "来源",
  source: "来源",
  status: "状态",
  reason: "原因",
  message: "说明",
  detail: "详情",
  complete: "完整性",
  code: "代码",
};

export function warningEntries(warning: unknown): { label: string; value: string }[] {
  if (typeof warning === "string") return [{ label: "说明", value: warning }];
  if (!warning || typeof warning !== "object")
    return [{ label: "说明", value: String(warning) }];
  return Object.entries(warning as Record<string, unknown>).map(([key, value]) => ({
    label: warningLabels[key] ?? key,
    value:
      value == null
        ? "—"
        : typeof value === "object"
          ? Array.isArray(value)
            ? value.join("、")
            : JSON.stringify(value)
          : String(value),
  }));
}

function SourceEvidence({ run }: { run: SubdomainRun }) {
  const progress = useDebounce(run.progress, 1500);
  const resource = useResource(
    (signal) => getSourceExecutions(run.id, signal),
    [run.id, run.status, progress],
  );
  const catalog = useResource(getSourceCatalog);
  const sourceName = (id: string) =>
    catalog.data?.items.find((item) => item.id === id)?.name ?? id;
  const skipped = describeSkippedSources(run);
  const columns: TableProps<SourceExecution>["columns"] = [
    {
      title: "根域名 / 来源",
      width: 260,
      render: (_, row) => (
        <div>
          <CopyCell value={row.root_domain} mono />
          <small className="block muted">{row.source_id}</small>
        </div>
      ),
    },
    {
      title: "执行状态",
      dataIndex: "status",
      width: 120,
      render: (value: string) => (
        <Pill
          tone={
            ["complete", "succeeded"].includes(value)
              ? "success"
              : value === "failed"
                ? "warning"
                : "neutral"
          }
        >
          {(
            {
              complete: "已完成",
              succeeded: "已完成",
              failed: "未完整",
              skipped: "已跳过",
              running: "运行中",
            } as Record<string, string>
          )[value] ?? value}
        </Pill>
      ),
    },
    { title: "候选", dataIndex: "candidate_count", width: 90, align: "right" },
    {
      title: "页 / 请求",
      width: 100,
      align: "right",
      render: (_, row) => `${row.pages} / ${row.requests}`,
    },
    {
      title: "耗时",
      width: 110,
      align: "right",
      render: (_, row) => <span className="mono">{row.elapsed_ms} ms</span>,
    },
    {
      title: "覆盖范围与证据",
      render: (_, row) => (
        <span className="secondary">
          {(typeof row.error === "string" ? row.error : row.error?.message) ||
            row.coverage_note ||
            (row.cache_hit ? "命中缓存" : "—")}
        </span>
      ),
    },
  ];
  return (
    <>
      {skipped.length > 0 && (
        <div className="skipped-sources">
          <div className="skipped-heading">
            <strong>未参与源 {skipped.length} 个</strong>
            <a href="#subdomain-sources">前往配置 →</a>
          </div>
          <div className="skipped-list">
            {skipped.map((item) => (
              <div className="skipped-row" key={item.sourceId}>
                <span className="soft-label">{sourceName(item.sourceId)}</span>
                <span className="secondary">{item.reason}</span>
              </div>
            ))}
          </div>
        </div>
      )}
      {resource.error && (
        <LoadError
          message={resource.error}
          retry={() => void resource.reload()}
        />
      )}
      <Table<SourceExecution>
        rowKey={(row) => `${row.root_domain}:${row.source_id}`}
        columns={columns}
        dataSource={resource.data?.items ?? []}
        loading={resource.loading}
        scroll={{ x: 900 }}
        pagination={{ defaultPageSize: 20, showSizeChanger: true }}
      />
    </>
  );
}

export function SubdomainResultPanel({
  run,
  streamed,
}: {
  run: SubdomainRun;
  streamed?: ResultData;
}) {
  const [tab, setTab] = useState("results");
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(20);
  const [keyword, setKeyword] = useState("");
  const [source, setSource] = useState("");
  const [httpAlive, setHttpAlive] = useState("all");
  const [view, setView] = useState<SubdomainResultView>("all");
  const term = useDebounce(keyword);
  const ended = isTerminal(run.status);
  const resource = useResource(
    (signal) =>
      ended
        ? getSubdomainResults(
            run.id,
            size,
            undefined,
            (page - 1) * size,
            term,
            view,
            source,
            httpAlive,
            signal,
          )
        : Promise.resolve(null),
    [run.id, ended, page, size, term, view, source, httpAlive],
  );
  const liveRows = (streamed?.items ?? []).filter(
    (row) =>
      (!term ||
        `${row.hostname} ${row.title} ${row.ips.join(" ")}`
          .toLowerCase()
          .includes(term.toLowerCase())) &&
      (!source || row.sources.includes(source)) &&
      (httpAlive === "all" ||
        (httpAlive === "alive"
          ? row.http_status != null && row.http_status > 0
          : !row.http_status)) &&
      (view === "all" || (view === "web" ? !!row.http_status : row.wildcard)),
  );
  // Do not fall back to the previous page while a new filter is loading:
  // showing stale rows under new filter controls is worse than a spinner.
  const rows = ended
    ? resource.loading
      ? []
      : (resource.data?.items ?? [])
    : liveRows.slice((page - 1) * size, page * size);
  const total = ended
    ? resource.loading
      ? 0
      : (resource.data?.total ?? 0)
    : liveRows.length;
  const sources = [
    ...new Set([
      ...(run.selected_sources ?? []),
      ...(streamed?.items ?? []).flatMap((row) => row.sources),
    ]),
  ];
  const warnings = run.warnings ?? [];
  const columns: TableProps<SubdomainResult>["columns"] = [
    {
      title: "主机名",
      dataIndex: "hostname",
      width: 250,
      render: (value: string, row) => (
        <div className="host-cell">
          <CopyCell value={value} mono />
          {row.http_url && (
            <a
              href={row.http_url}
              target="_blank"
              rel="noreferrer"
              aria-label={`打开 ${value}`}
            >
              <ExportOutlined />
            </a>
          )}
        </div>
      ),
    },
    {
      title: "IP 地址",
      width: 165,
      render: (_, row) => <SpaceIps ips={row.ips} />,
    },
    {
      title: "DNS / CDN",
      width: 165,
      render: (_, row) => (
        <div className="dns-cell">
          {row.cdn?.is_cdn ? (
            <Pill tone="info">CDN · {row.cdn.provider ?? "未知"}</Pill>
          ) : (
            <span className="secondary">
              {row.canonical_name ? "CNAME" : "A / AAAA"}
            </span>
          )}
          {row.wildcard && (
            <Tooltip title={row.wildcard_reason}>
              <span className="soft-label">泛解析</span>
            </Tooltip>
          )}
          {row.canonical_name && (
            <Tooltip title={row.canonical_name}>
              <small className="mono truncate">{row.canonical_name}</small>
            </Tooltip>
          )}
        </div>
      ),
    },
    {
      title: "HTTP / 站点标题",
      width: 245,
      render: (_, row) => (
        <div className="http-cell">
          <Pill
            tone={
              !row.http_status
                ? "neutral"
                : row.http_status < 400
                  ? "success"
                  : row.http_status < 500
                    ? "warning"
                    : "danger"
            }
          >
            {row.http_status ?? (run.options.http_probe ? "待探测" : "未启用")}
          </Pill>
          <Tooltip title={row.title}>
            <span className="truncate secondary">{row.title || "—"}</span>
          </Tooltip>
        </div>
      ),
    },
    {
      title: "发现来源",
      width: 190,
      render: (_, row) => (
        <div className="source-labels">
          {row.sources.slice(0, 2).map((value) => (
            <span className="soft-label" key={value}>
              {value}
            </span>
          ))}
          {row.sources.length > 2 && (
            <Popover
              content={
                <div className="source-popover">
                  {row.sources.map((value) => (
                    <span key={value}>{value}</span>
                  ))}
                </div>
              }
            >
              <span className="soft-label">+{row.sources.length - 2}</span>
            </Popover>
          )}
        </div>
      ),
    },
  ];
  return (
    <section className="panel result-panel">
      <Tabs
        activeKey={tab}
        onChange={setTab}
        items={[
          {
            key: "results",
            label: (
              <>
                子域名结果{" "}
                <span className="tab-count">{number(run.discovered)}</span>
              </>
            ),
          },
          { key: "sources", label: "每源执行明细" },
          {
            key: "warnings",
            label: (
              <>
                覆盖警告 <span className="tab-count">{warnings.length}</span>
              </>
            ),
          },
        ]}
      />
      {tab === "sources" ? (
        <SourceEvidence run={run} />
      ) : tab === "warnings" ? (
        <div className="warnings-list">
          {warnings.length ? (
            warnings.map((warning, index) => (
              <div className="warning-row" key={index}>
                <Pill tone="warning">覆盖提示 {index + 1}</Pill>
                <dl className="warning-structured">
                  {warningEntries(warning).map((entry) => (
                    <div key={entry.label}>
                      <dt>{entry.label}</dt>
                      <dd>{entry.value}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            ))
          ) : (
            <p className="muted">当前任务没有来源覆盖警告。</p>
          )}
          <p className="field-help">
            警告独立于有效 DNS 结果保留；未完成的源不会被伪装为完整覆盖。
          </p>
        </div>
      ) : (
        <>
          <div className="table-toolbar">
            <Segmented
              value={view}
              options={[
                { label: "全部结果", value: "all" },
                { label: "Web 资产", value: "web" },
                { label: "泛解析", value: "wildcard" },
              ]}
              onChange={(value) => {
                setView(value as SubdomainResultView);
                setPage(1);
              }}
            />
            <div className="toolbar-end">
              <Input
                allowClear
                prefix={<SearchOutlined />}
                placeholder="搜索主机、IP、标题"
                aria-label="搜索子域名"
                value={keyword}
                onChange={(event) => {
                  setKeyword(event.target.value);
                  setPage(1);
                }}
              />
              <Select
                aria-label="按源筛选"
                value={source}
                options={[
                  { label: "全部来源", value: "" },
                  ...sources.map((value) => ({ label: value, value })),
                ]}
                onChange={(value) => {
                  setSource(value);
                  setPage(1);
                }}
              />
              <Select
                aria-label="HTTP 存活状态"
                value={httpAlive}
                options={[
                  { label: "HTTP 全部", value: "all" },
                  { label: "HTTP 存活", value: "alive" },
                  { label: "无 HTTP 响应", value: "dead" },
                ]}
                onChange={(value) => {
                  setHttpAlive(value);
                  setPage(1);
                }}
              />
            </div>
          </div>
          <div className="table-inline-note">
            {ended
              ? resource.loading
                ? "正在按当前筛选条件加载结果…"
                : `已完成分页校准 · 全任务 ${number(resource.data?.counts.all)} 条有效 DNS 结果`
              : `实时增量 · 已加载 ${number(streamed?.items.length)} 条 / 全任务发现 ${number(run.discovered)} 条；筛选范围为已加载结果`}
            {warnings.length > 0 && (
              <button
                className="text-link warning-link"
                onClick={() => setTab("warnings")}
              >
                {warnings.length} 条覆盖警告 →
              </button>
            )}
          </div>
          {resource.error && (
            <LoadError
              message={resource.error}
              retry={() => void resource.reload()}
            />
          )}
          <TableFrame
            pagination={{
              current: page,
              pageSize: size,
              total,
              onChange: (next, nextSize) => {
                setPage(nextSize === size ? next : 1);
                setSize(nextSize);
              },
            }}
          >
            <Table<SubdomainResult>
              rowKey="id"
              columns={columns}
              dataSource={rows}
              loading={ended && resource.loading}
              scroll={{ x: 1050 }}
              pagination={false}
              expandable={{
                expandedRowRender: (row) => (
                  <Descriptions
                    size="small"
                    column={2}
                    items={[
                      {
                        key: "root",
                        label: "根域名",
                        children: <CopyCell value={row.root_domain} mono />,
                      },
                      {
                        key: "dns",
                        label: "DNS 状态",
                        children: row.dns_status,
                      },
                      {
                        key: "cname",
                        label: "CNAME",
                        children: <CopyCell value={row.canonical_name} mono />,
                      },
                      {
                        key: "ip",
                        label: "全部 IP",
                        children: row.ips.map((ip) => (
                          <CopyCell key={ip} value={ip} mono />
                        )),
                      },
                      {
                        key: "sources",
                        label: "来源证据",
                        children: row.sources.join(" · "),
                      },
                      {
                        key: "http",
                        label: "访问地址",
                        children: <CopyCell value={row.http_url} mono />,
                      },
                    ]}
                  />
                ),
              }}
            />
          </TableFrame>
        </>
      )}
    </section>
  );
}

function SpaceIps({ ips }: { ips: string[] }) {
  return (
    <div className="host-cell">
      <CopyCell value={ips[0]} mono />
      {ips.length > 1 && (
        <Popover
          content={
            <div className="source-popover">
              {ips.map((ip) => (
                <CopyCell key={ip} value={ip} mono />
              ))}
            </div>
          }
        >
          <span className="soft-label">+{ips.length - 1}</span>
        </Popover>
      )}
    </div>
  );
}
