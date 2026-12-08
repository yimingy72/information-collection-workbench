import { useEffect, useRef, useState } from "react";
import type { Key } from "react";
import {
  App,
  Button,
  Input,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Table,
  Tooltip,
} from "antd";
import type { TableProps } from "antd";
import {
  ArrowRightOutlined,
  DeleteOutlined,
  DownloadOutlined,
  GlobalOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  SearchOutlined,
} from "@ant-design/icons";
import {
  deleteHistory,
  getAllSubdomainResults,
  getQuery,
  getSubdomainRun,
  listHistory,
} from "../api";
import {
  LoadError,
  PageHeading,
  Pill,
  TaskStatus,
  errorText,
  isTerminal,
  number,
  safeStorage,
  taskPath,
} from "../components/ui";
import { TableFrame } from "../components/TableFrame";
import { exportPlan, exportQuery, exportSubdomains } from "../export";
import { formatDate, formatDuration } from "../formatters";
import { useDebounce, useResource } from "../hooks/useResource";
import type { HistoryItem } from "../types";

const statuses = [
  { label: "全部状态", value: "" },
  { label: "排队中", value: "queued" },
  { label: "运行中", value: "running" },
  { label: "已完成", value: "succeeded" },
  { label: "部分完成", value: "partial" },
  { label: "失败", value: "failed" },
  { label: "已取消", value: "cancelled" },
];

const phaseLabels: Record<string, string> = {
  investment: "企业股权穿透",
  investment_retry: "股权补查",
  icp: "ICP 备案查询",
  collecting: "多源采集",
  resolving: "DNS 解析",
  probing: "HTTP 存活探测",
  queued: "排队等待",
  completed: "已完成",
};

/** Compare the browser's local calendar day, matching the overview KPI. */
export function isToday(value: string, now = new Date()) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return false;
  return (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  );
}

export default function TasksPage({
  route,
  onNavigate,
}: {
  route: string;
  onNavigate: (path: string) => void;
}) {
  const { message } = App.useApp();
  const search = new URLSearchParams(route.split("?")[1]);
  const urlKeyword = search.get("keyword") ?? "";
  const [keyword, setKeyword] = useState(urlKeyword);
  const debounced = useDebounce(keyword);
  const status = search.get("status") ?? "";
  const kind = search.get("kind") ?? "";
  const range = search.get("range") ?? "";
  const page = Math.max(1, Number(search.get("page")) || 1);
  const pageSize = Math.min(
    100,
    Math.max(10, Number(search.get("size")) || 20),
  );
  const [selected, setSelected] = useState<Key[]>([]);
  const [busy, setBusy] = useState(false);
  const refreshing = useRef(false);

  const update = (values: Record<string, string | number | null>) => {
    const next = new URLSearchParams(route.split("?")[1]);
    Object.entries(values).forEach(([key, value]) => {
      if (value === "" || value === null) next.delete(key);
      else next.set(key, String(value));
    });
    onNavigate(`tasks${next.size ? `?${next}` : ""}`);
  };

  // Keep the input in sync when the browser back/forward buttons change hash.
  useEffect(() => {
    setKeyword((current) => (current === urlKeyword ? current : urlKeyword));
  }, [urlKeyword]);
  useEffect(() => {
    if (debounced === urlKeyword) return;
    update({ keyword: debounced.trim() || null, page: null });
  }, [debounced, urlKeyword]);

  const data = useResource(
    async (signal) => {
      if (range !== "today")
        return listHistory(page, pageSize, debounced, status, kind, signal);
      // The history endpoint currently has no date parameter. Fetch today's
      // bounded result set and paginate locally so the overview KPI and the
      // list agree instead of silently showing all successful tasks.
      const collected: HistoryItem[] = [];
      for (let offset = 0; offset < 2000; offset += 200) {
        const response = await listHistory(
          offset / 200 + 1,
          200,
          debounced,
          status,
          kind,
          signal,
        );
        collected.push(...response.items);
        if (response.items.length < 200 || collected.length >= response.total)
          break;
      }
      const today = collected.filter((item) => isToday(item.created_at));
      return {
        items: today.slice((page - 1) * pageSize, page * pageSize),
        total: today.length,
      };
    },
    [page, pageSize, debounced, status, kind, range],
  );
  useEffect(() => {
    setSelected([]);
  }, [page, pageSize, status, kind, debounced, range]);

  // Silent refresh only while work is active. The in-flight guard prevents
  // overlapping requests when the API is slower than 8 seconds.
  useEffect(() => {
    const active = (data.data?.items ?? []).some((item) =>
      ["running", "queued"].includes(item.status),
    );
    if (!active) return;
    const timer = setInterval(() => {
      if (document.hidden || refreshing.current || data.loading) return;
      refreshing.current = true;
      void data.reload({ silent: true }).finally(() => {
        refreshing.current = false;
      });
    }, 8000);
    return () => clearInterval(timer);
  }, [data.data, data.loading, data.reload]);

  const open = (run: HistoryItem) => {
    safeStorage.setSession("tasks-return", route);
    onNavigate(taskPath(run.kind, run.id));
  };
  const selectedItems = (data.data?.items ?? []).filter((run) =>
    selected.includes(`${run.kind}:${run.id}`),
  );
  const exportItems = async (items: HistoryItem[]) => {
    if (!items.length) return;
    setBusy(true);
    try {
      for (const item of items) {
        const plan = exportPlan(item.status);
        const options = {
          partial: plan.partial,
          status: item.status,
          mode: plan.mode,
        };
        if (item.kind === "collection") exportQuery(await getQuery(item.id), options);
        else {
          const [run, result] = await Promise.all([
            getSubdomainRun(item.id),
            getAllSubdomainResults(item.id, {
              allowPartial: plan.partial,
            }),
          ]);
          exportSubdomains(run, result.items, options);
        }
      }
      if (items.length === 1) message.success(exportPlan(items[0].status).success);
      else if (items.every((item) => exportPlan(item.status).mode === "complete"))
        message.success(`完整 Excel 已导出（${items.length} 个任务）`);
      else
        message.success(
          `已导出 ${items.length} 个任务的结果；未完整任务的文件名标注 -partial`,
        );
    } catch (error) {
      message.error(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  const remove = async (items: HistoryItem[]) => {
    if (!items.length) return;
    setBusy(true);
    try {
      await deleteHistory(items.map(({ kind, id }) => ({ kind, id })));
      setSelected([]);
      if (items.length === data.data?.items.length && page > 1)
        update({ page: page - 1 <= 1 ? null : page - 1 });
      else void data.reload({ silent: true });
      message.success(
        items.length === 1 ? "任务及结果已删除" : "所选任务及结果已删除",
      );
    } catch (error) {
      message.error(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  const clearFilters = () => {
    setKeyword("");
    onNavigate("tasks");
  };
  const hasFilters = !!keyword || !!status || !!kind || range === "today";
  const columns: TableProps<HistoryItem>["columns"] = [
    {
      title: "扫描目标",
      key: "target",
      width: 240,
      render: (_, row) => (
        <div className="task-target">
          <span className="task-icon">
            {row.kind === "collection" ? (
              <SafetyCertificateOutlined />
            ) : (
              <GlobalOutlined />
            )}
          </span>
          <div>
            <button className="table-link" onClick={() => open(row)}>
              {row.title}
            </button>
            <small className="mono">{row.id.slice(0, 8)}</small>
          </div>
        </div>
      ),
    },
    {
      title: "类型",
      key: "kind",
      width: 118,
      render: (_, row) => (
        <span className="secondary task-kind">
          {row.kind === "collection" ? "企业 → ICP" : "子域名收集"}
        </span>
      ),
    },
    {
      title: "状态",
      dataIndex: "status",
      width: 98,
      render: (value: string) => <TaskStatus status={value} />,
    },
    {
      title: "进度 / 发现",
      key: "progress",
      width: 156,
      render: (_, row) => {
        if (row.kind === "subdomain")
          return (
            <div className="progress-cell">
              <span className="numeric">
                发现 {number(row.summary.discovered ?? row.summary.progress)} 个
              </span>
              <small>{phaseLabels[row.summary.phase ?? ""] ?? "子域名扫描"}</small>
            </div>
          );
        const progress = row.summary.progress ?? 0;
        const note = !isTerminal(row.status)
          ? (phaseLabels[row.summary.phase ?? ""] ?? "阶段进行中")
          : row.status === "partial"
            ? "部分完成"
            : row.status === "succeeded"
              ? "已完成"
              : "未完整";
        return (
          <Tooltip title="企业发现数不等于 ICP 查询完成度；完整进度请进入任务详情查看流水线。">
            <div className="progress-cell">
              <span className="numeric">发现 {number(progress)} 家</span>
              <small>{note}</small>
            </div>
          </Tooltip>
        );
      },
    },
    {
      title: "耗时",
      key: "duration",
      width: 104,
      align: "right",
      render: (_, row) => (
        <span className="numeric secondary task-duration">
          {formatDuration(row.started_at, row.finished_at)}
        </span>
      ),
    },
    {
      title: "创建时间",
      dataIndex: "created_at",
      width: 120,
      render: (value: string) => (
        <Tooltip title={formatDate(value)}>
          <span className="secondary numeric">
            {formatDate(value).slice(5, 16)}
          </span>
        </Tooltip>
      ),
    },
    {
      title: "操作",
      key: "actions",
      width: 110,
      align: "right",
      render: (_, row) => {
        const plan = exportPlan(row.status);
        const running = ["running", "queued"].includes(row.status);
        return (
          <Space size={0} className="row-actions">
            <Tooltip
              title={
                plan.partial
                  ? `${plan.label}（文件名标注 -partial）`
                  : plan.label
              }
            >
              <Button
                type="text"
                size="small"
                icon={<DownloadOutlined />}
                aria-label={`${plan.label} ${row.title}`}
                disabled={busy}
                onClick={() => void exportItems([row])}
              />
            </Tooltip>
            <Tooltip title="查看详情">
              <Button
                type="text"
                size="small"
                icon={<ArrowRightOutlined />}
                aria-label={`查看 ${row.title}`}
                onClick={() => open(row)}
              />
            </Tooltip>
            <Popconfirm
              title="删除这个任务？"
              description="任务及其全部结果将被删除，此操作不可撤销。"
              onConfirm={() => void remove([row])}
              disabled={running}
            >
              <Tooltip title={running ? "运行中的任务不能删除" : "删除任务"}>
                <Button
                  type="text"
                  size="small"
                  danger
                  icon={<DeleteOutlined />}
                  aria-label={`删除 ${row.title}`}
                  disabled={busy || running}
                />
              </Tooltip>
            </Popconfirm>
          </Space>
        );
      },
    },
  ];
  return (
    <div className="page">
      <PageHeading
        eyebrow="INTELLIGENCE OPERATIONS"
        title="扫描任务"
        description="每一次扫描，从启动到完整结果，都在这里。"
        actions={
          <Button
            icon={<ReloadOutlined />}
            loading={data.loading}
            onClick={() => void data.reload()}
          >
            刷新任务
          </Button>
        }
      />
      <div className="panel task-list-panel">
        <div className="table-toolbar">
          <Segmented
            value={kind}
            options={[
              { label: "全部扫描", value: "" },
              { label: "企业 → ICP", value: "collection" },
              { label: "子域名", value: "subdomain" },
            ]}
            onChange={(value) =>
              update({ kind: value || null, page: null })
            }
          />
          <div className="toolbar-end">
            <Input
              allowClear
              prefix={<SearchOutlined />}
              placeholder="搜索目标或任务"
              aria-label="搜索任务"
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
            />
            <Select
              aria-label="任务状态"
              value={status}
              options={statuses}
              onChange={(value) =>
                update({ status: value || null, page: null })
              }
            />
            <Select
              aria-label="创建时间范围"
              value={range}
              options={[
                { label: "全部时间", value: "" },
                { label: "今天创建", value: "today" },
              ]}
              onChange={(value) =>
                update({ range: value || null, page: null })
              }
            />
          </div>
        </div>
        {data.error && (
          <LoadError message={data.error} retry={() => void data.reload()} />
        )}
        {!!selected.length && (
          <div className="selection-bar">
            <span>
              已选择当前页 <b>{selected.length}</b> 项
            </span>
            <Space>
              <Button
                size="small"
                icon={<DownloadOutlined />}
                loading={busy}
                disabled={!selectedItems.length}
                onClick={() => void exportItems(selectedItems)}
              >
                批量导出
              </Button>
              <Popconfirm
                title="删除所选任务及全部结果？"
                description="此操作不可撤销，运行中的任务不能删除。"
                onConfirm={() => void remove(selectedItems)}
              >
                <Button
                  size="small"
                  danger
                  icon={<DeleteOutlined />}
                  disabled={
                    busy ||
                    !selectedItems.length ||
                    selectedItems.some((item) =>
                      ["running", "queued"].includes(item.status),
                    )
                  }
                >
                  批量删除
                </Button>
              </Popconfirm>
              <Button type="text" size="small" onClick={() => setSelected([])}>
                取消选择
              </Button>
            </Space>
          </div>
        )}
        {range === "today" && (
          <p className="table-inline-note">
            <span>
              <Pill tone="info">今天</Pill> 仅显示本地时间今天创建的任务
            </span>
            <button className="text-link" onClick={clearFilters}>
              清除时间筛选
            </button>
          </p>
        )}
        <TableFrame
          pagination={{
            current: page,
            pageSize,
            total: data.data?.total ?? 0,
            onChange: (next, size) =>
              update({
                page: next === 1 ? null : next,
                size: size === 20 ? null : size,
              }),
          }}
        >
          <Table<HistoryItem>
            columns={columns}
            dataSource={data.data?.items ?? []}
            rowKey={(row) => `${row.kind}:${row.id}`}
            loading={data.loading}
            pagination={false}
            scroll={{ x: 978 }}
            rowSelection={{ selectedRowKeys: selected, onChange: setSelected }}
            locale={{
              emptyText: (
                <div className="table-empty">
                  {hasFilters ? (
                    <>
                      <p>暂无符合当前筛选条件的任务</p>
                      <Button size="small" onClick={clearFilters}>
                        清除筛选
                      </Button>
                    </>
                  ) : (
                    <p>还没有扫描任务，点击右上角「新建扫描」开始。</p>
                  )}
                </div>
              ),
            }}
          />
        </TableFrame>
      </div>
      <div className="table-bottom-note">
        <Pill>完整保留历史记录</Pill>
        <span>
          导出口径：仅完整成功的任务标记“完整 Excel”；运行中或部分完成的任务会导出快照，文件名带 -partial。
        </span>
      </div>
    </div>
  );
}
