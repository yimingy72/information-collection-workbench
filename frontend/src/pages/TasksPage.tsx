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
  CopyCell,
  LoadError,
  PageHeading,
  Pill,
  TaskStatus,
  errorText,
  taskPath,
} from "../components/ui";
import { TableFrame } from "../components/TableFrame";
import { exportQuery, exportSubdomains } from "../export";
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

export default function TasksPage({
  route,
  onNavigate,
}: {
  route: string;
  onNavigate: (path: string) => void;
}) {
  const { message } = App.useApp();
  const search = new URLSearchParams(route.split("?")[1]);
  const [keyword, setKeyword] = useState(search.get("keyword") ?? "");
  const debounced = useDebounce(keyword);
  const status = search.get("status") ?? "";
  const kind = search.get("kind") ?? "";
  const page = Math.max(1, Number(search.get("page")) || 1);
  const pageSize = Math.min(
    100,
    Math.max(10, Number(search.get("size")) || 20),
  );
  const [selected, setSelected] = useState<Key[]>([]);
  const [busy, setBusy] = useState(false);
  const data = useResource(
    () => listHistory(page, pageSize, debounced, status, kind),
    [page, pageSize, debounced, status, kind],
  );
  const initialKeyword = useRef(true);

  const update = (values: Record<string, string | number>) => {
    const next = new URLSearchParams(route.split("?")[1]);
    Object.entries(values).forEach(([key, value]) =>
      value === "" || value === 1
        ? next.delete(key)
        : next.set(key, String(value)),
    );
    onNavigate(`tasks${next.size ? `?${next}` : ""}`);
  };
  useEffect(() => {
    if (initialKeyword.current) {
      initialKeyword.current = false;
      return;
    }
    update({ keyword: debounced, page: 1 });
  }, [debounced]);
  useEffect(() => {
    setSelected([]);
  }, [page, pageSize, status, kind, debounced]);

  const open = (run: HistoryItem) => {
    sessionStorage.setItem("tasks-return", route);
    onNavigate(taskPath(run.kind, run.id));
  };
  const selectedItems = (data.data?.items ?? []).filter((run) =>
    selected.includes(`${run.kind}:${run.id}`),
  );
  const exportItems = async (items: HistoryItem[]) => {
    setBusy(true);
    try {
      for (const item of items) {
        if (item.kind === "collection") exportQuery(await getQuery(item.id));
        else {
          const [run, result] = await Promise.all([
            getSubdomainRun(item.id),
            getAllSubdomainResults(item.id),
          ]);
          exportSubdomains(run, result.items);
        }
      }
      message.success(`已导出 ${items.length} 个完整结果工作簿`);
    } catch (error) {
      message.error(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    setBusy(true);
    try {
      await deleteHistory(selectedItems.map(({ kind, id }) => ({ kind, id })));
      setSelected([]);
      if (selectedItems.length === data.data?.items.length && page > 1)
        update({ page: page - 1 });
      else void data.reload();
      message.success("所选任务及结果已删除");
    } catch (error) {
      message.error(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  const columns: TableProps<HistoryItem>["columns"] = [
    {
      title: "扫描目标",
      key: "target",
      width: 300,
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
      width: 145,
      render: (_, row) => (
        <span className="secondary">
          {row.kind === "collection" ? "企业股权 → ICP" : "子域名收集"}
        </span>
      ),
    },
    {
      title: "状态",
      dataIndex: "status",
      width: 120,
      render: (value: string) => <TaskStatus status={value} />,
    },
    {
      title: "进度 / 发现",
      key: "progress",
      width: 140,
      align: "right",
      render: (_, row) => (
        <span className="numeric">
          {row.kind === "subdomain"
            ? `${row.summary.discovered ?? "—"} 个子域名`
            : `${row.summary.progress ?? "—"} / ${row.summary.total ?? "发现中"}`}
        </span>
      ),
    },
    {
      title: "耗时",
      key: "duration",
      width: 135,
      align: "right",
      render: (_, row) => (
        <span className="numeric secondary">
          {formatDuration(row.started_at, row.finished_at)}
        </span>
      ),
    },
    {
      title: "创建时间",
      dataIndex: "created_at",
      width: 155,
      render: (value: string) => (
        <Tooltip title={formatDate(value)}>
          <span className="secondary numeric">
            {formatDate(value).slice(5, 16)}
          </span>
        </Tooltip>
      ),
    },
    {
      title: "",
      key: "actions",
      width: 90,
      render: (_, row) => (
        <Space size={0}>
          <Tooltip title="导出完整 Excel">
            <Button
              type="text"
              size="small"
              icon={<DownloadOutlined />}
              aria-label={`导出 ${row.title}`}
              disabled={busy}
              onClick={() => void exportItems([row])}
            />
          </Tooltip>
          <Button
            type="text"
            size="small"
            icon={<ArrowRightOutlined />}
            aria-label={`查看 ${row.title}`}
            onClick={() => open(row)}
          />
        </Space>
      ),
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
            onChange={(value) => update({ kind: value, page: 1 })}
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
              onChange={(value) => update({ status: value, page: 1 })}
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
                onClick={() => void exportItems(selectedItems)}
              >
                批量导出
              </Button>
              <Popconfirm
                title="删除所选任务及全部结果？"
                description="此操作不可撤销，运行中的任务不能删除。"
                onConfirm={remove}
              >
                <Button
                  size="small"
                  danger
                  icon={<DeleteOutlined />}
                  disabled={
                    busy ||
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
        <TableFrame
          pagination={{
            current: page,
            pageSize,
            total: data.data?.total ?? 0,
            onChange: (next, size) =>
              update({ page: size === pageSize ? next : 1, size }),
          }}
        >
          <Table<HistoryItem>
            columns={columns}
            dataSource={data.data?.items ?? []}
            rowKey={(row) => `${row.kind}:${row.id}`}
            loading={data.loading}
            pagination={false}
            scroll={{ x: 1120 }}
            rowSelection={{ selectedRowKeys: selected, onChange: setSelected }}
          />
        </TableFrame>
      </div>
      <div className="table-bottom-note">
        <Pill>完整保留历史记录</Pill>
        <span>导出为 Excel .xls；企业任务包含股权与 ICP 两个工作表。</span>
      </div>
    </div>
  );
}
