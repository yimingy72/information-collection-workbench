import { useEffect, useMemo, useRef, useState } from "react";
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
  Tabs,
  Tooltip,
} from "antd";
import type { TableProps } from "antd";
import {
  ArrowRightOutlined,
  ReloadOutlined,
  SearchOutlined,
} from "@ant-design/icons";
import { getIcpCompanies, retryIcpCompanies } from "../api";
import {
  CopyCell,
  LoadError,
  Pill,
  errorText,
  isTerminal,
  number,
} from "./ui";
import { TableFrame } from "./TableFrame";
import { formatHoldingPercent, sourceTags } from "../formatters";
import { useDebounce, useResource } from "../hooks/useResource";
import type {
  IcpCompany,
  IcpCompanies as IcpCompanyData,
  IcpRow,
  InvestmentRow,
  QueryView,
  Run,
} from "../types";
import type { ScanSeed } from "./NewScanDrawer";

type TreeRow = InvestmentRow & { key: string; children?: TreeRow[] };

type SortState = { key: string; order: "ascend" | "descend" } | null;

/** Include every visible field so duplicate licence rows cannot collide. */
const icpRowKey = (row: IcpRow) =>
  [
    row.domain,
    row.unit_name,
    row.main_licence,
    row.service_licence,
    row.update_time,
  ].join("\0");

type SubjectFilter =
  | "all"
  | "found"
  | "empty"
  | "pending"
  | "incomplete"
  | "unknown";

const SUBJECT_VIEW: Record<SubjectFilter, string> = {
  all: "all",
  found: "all",
  empty: "empty",
  pending: "pending",
  incomplete: "pending",
  unknown: "pending",
};

const LOCAL_SUBJECT_FILTERS = new Set<SubjectFilter>([
  "found",
  "pending",
  "incomplete",
  "unknown",
]);

const subjectMatches = (row: IcpCompany, filter: SubjectFilter) => {
  if (filter === "found")
    return row.status === "complete" && row.record_count > 0;
  if (filter === "pending")
    return row.status === "pending" || row.status === "running";
  if (filter === "incomplete") return row.status === "incomplete";
  if (filter === "unknown") return row.status === "unknown";
  return true;
};

const classifyReason = (reason: string) => {
  if (/预算|超时|timeout|deadline|time budget/i.test(reason))
    return { label: "预算超时", tone: "warning" };
  if (/创宇盾|盾|challenge|拦截|滑块/i.test(reason))
    return { label: "创宇盾拦截", tone: "danger" };
  if (/代理|proxy|egress|出口|429|409|冷却|cooldown/i.test(reason))
    return { label: "代理异常", tone: "warning" };
  if (/上游|总数|总\u00a0?数|不一致|5\d\d|接口|服务端|upstream|total/i.test(reason))
    return { label: "上游异常", tone: "danger" };
  return { label: "其他", tone: "neutral" };
};

function investmentTree(rows: InvestmentRow[]) {
  const outgoing = new Map<string, number[]>();
  const parentKeys = new Set<string>();
  rows.forEach((row, index) => {
    const key = `${row.depth}\0${row.parent_name}`;
    outgoing.set(key, [...(outgoing.get(key) ?? []), index]);
    parentKeys.add(`${row.depth + 1}\0${row.child_name}`);
  });
  const used = new Set<number>();
  const build = (
    row: InvestmentRow,
    index: number,
    ancestors: Set<string>,
  ): TreeRow => {
    used.add(index);
    const next = new Set(ancestors).add(row.child_name);
    const children = (outgoing.get(`${row.depth + 1}\0${row.child_name}`) ?? [])
      .filter(
        (childIndex) =>
          !used.has(childIndex) && !next.has(rows[childIndex].child_name),
      )
      .map((childIndex) => build(rows[childIndex], childIndex, next));
    return {
      ...row,
      key: `${index}-${[...ancestors].join("/")}`,
      ...(children.length ? { children } : {}),
    };
  };
  const roots = rows.flatMap((row, index) =>
    !parentKeys.has(`${row.depth}\0${row.parent_name}`)
      ? [build(row, index, new Set([row.parent_name]))]
      : [],
  );
  rows.forEach((row, index) => {
    if (!used.has(index))
      roots.push(build(row, index, new Set([row.parent_name])));
  });
  return roots;
}

/** Local filters that need the complete (bounded) subject set, not one page. */
async function loadAllSubjects(
  runId: string,
  view: string,
  signal: AbortSignal,
): Promise<IcpCompanyData> {
  const items: IcpCompany[] = [];
  let counts: IcpCompanyData["counts"] | undefined;
  for (let offset = 0; offset < 4000; offset += 200) {
    const response = await getIcpCompanies(
      runId,
      view,
      offset / 200 + 1,
      200,
      signal,
    );
    counts = response.counts;
    items.push(...response.items);
    if (response.items.length < 200 || items.length >= response.total) break;
  }
  return {
    items,
    total: items.length,
    counts: counts ?? {
      all_count: 0,
      pending_count: 0,
      empty_count: 0,
      found_count: 0,
    },
  };
}

function IcpCompanies({
  run,
  onRetry,
}: {
  run: Run;
  onRetry: (run: Run) => void;
}) {
  const { message } = App.useApp();
  const [filter, setFilter] = useState<SubjectFilter>("all");
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(20);
  const [selected, setSelected] = useState<Key[]>([]);
  const [busy, setBusy] = useState(false);
  const progress = useDebounce(run.progress, 1500);
  const localMode = LOCAL_SUBJECT_FILTERS.has(filter);
  const view = SUBJECT_VIEW[filter];
  const data = useResource(
    async (signal) =>
      localMode
        ? loadAllSubjects(run.id, view, signal)
        : getIcpCompanies(run.id, view, page, size, signal),
    [run.id, run.status, progress, view, localMode, page, size],
  );
  const counts = data.data?.counts;
  const running = !isTerminal(run.status);
  const filtered = useMemo(
    () =>
      localMode
        ? (data.data?.items ?? []).filter((row) => subjectMatches(row, filter))
        : (data.data?.items ?? []),
    [data.data?.items, filter, localMode],
  );
  const total = localMode ? filtered.length : (data.data?.total ?? 0);
  const rows = localMode
    ? filtered.slice((page - 1) * size, page * size)
    : (data.data?.items ?? []);
  useEffect(() => {
    if (total > 0 && (page - 1) * size >= total) setPage(1);
  }, [page, size, total]);
  const retry = async (names?: string[]) => {
    setBusy(true);
    try {
      const next = await retryIcpCompanies(run.id, names);
      message.success("补查任务已创建，正在打开实时详情");
      onRetry(next);
    } catch (error) {
      message.error(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  const defaultTargets =
    (counts?.pending_count ?? 0) +
    (counts?.zero_state_count ?? counts?.empty_count ?? 0);
  const targetCount = selected.length || defaultTargets;
  const columns: TableProps<IcpCompany>["columns"] = [
    {
      title: "公司主体",
      dataIndex: "company_name",
      width: 260,
      render: (value: string) => <CopyCell value={value} />,
    },
    {
      title: "核验状态",
      width: 140,
      render: (_, row) => {
        const label =
          row.status === "complete"
            ? row.record_count
              ? "有备案"
              : "明确无备案"
            : row.status === "incomplete"
              ? "不完整"
              : row.status === "unknown"
                ? "历史待核验"
                : row.status === "running"
                  ? running
                    ? "查询中"
                    : "已中断/未查"
                  : running
                    ? "排队查询中"
                    : "已中断/未查";
        return (
          <Pill
            tone={
              row.status === "complete"
                ? row.record_count
                  ? "success"
                  : "neutral"
                : row.status === "incomplete"
                  ? "warning"
                  : row.status === "running"
                    ? "info"
                    : "neutral"
            }
          >
            {label}
          </Pill>
        );
      },
    },
    {
      title: "已获取 / 官网总数",
      width: 145,
      align: "right",
      render: (_, row) => (
        <span className="numeric">
          {row.record_count} / {row.reported_total ?? "未知"}
        </span>
      ),
    },
    {
      title: "完整性证据",
      dataIndex: "reason",
      render: (value: string, row) => {
        if (row.status === "incomplete" && value) {
          const reason = classifyReason(value);
          return (
            <Tooltip title={value}>
              <span className={`reason-tag reason-${reason.tone}`}>
                {reason.label}
              </span>
            </Tooltip>
          );
        }
        const fallback =
          row.status === "incomplete"
            ? "查询未完成（原因未记录）"
            : row.status === "complete"
              ? row.from_cache
                ? "完整缓存，已核对官网总数"
                : "已核对官网总数"
              : row.status === "unknown"
                ? "历史任务缺少核验证据"
                : running
                  ? "等待查询"
                  : "已中断/未查";
        return (
          <Tooltip title={value}>
            <span className="secondary">{value || fallback}</span>
          </Tooltip>
        );
      },
    },
    {
      title: "操作",
      width: 84,
      align: "right",
      render: (_, row) => (
        <Popconfirm
          title={`补查「${row.company_name}」？`}
          description="将新建一个补查任务并消耗查询额度，原始结果保留。"
          onConfirm={() => void retry([row.company_name])}
          disabled={running || busy}
        >
          <Button type="link" size="small" disabled={running || busy}>
            补查
          </Button>
        </Popconfirm>
      ),
    },
  ];
  const chips: {
    key: SubjectFilter;
    label: string;
    count?: number;
    tone: string;
  }[] = [
    { key: "all", label: "全部主体", count: counts?.all_count, tone: "neutral" },
    {
      key: "found",
      label: "有备案",
      count: counts?.complete_state_count,
      tone: "success",
    },
    {
      key: "empty",
      label: "明确无备案",
      count: counts?.zero_state_count ?? counts?.empty_count,
      tone: "neutral",
    },
    {
      key: "pending",
      label: running ? "排队查询中" : "未执行/已中断",
      count: counts?.pending_state_count,
      tone: running ? "info" : "neutral",
    },
    {
      key: "incomplete",
      label: "不完整",
      count: counts?.failed_state_count,
      tone: "warning",
    },
    {
      key: "unknown",
      label: "历史待核验",
      count: counts?.unknown_state_count,
      tone: "neutral",
    },
  ];
  return (
    <>
      <div className="subject-counts" role="group" aria-label="主体状态筛选">
        {chips.map((chip) => (
          <button
            key={chip.key}
            className={`subject-chip${filter === chip.key ? " active" : ""}`}
            aria-pressed={filter === chip.key}
            onClick={() => {
              setFilter(chip.key);
              setPage(1);
              setSelected([]);
            }}
          >
            <i className={`health-${chip.tone === "success" ? "success" : chip.tone === "warning" ? "warning" : chip.tone === "info" ? "info" : "neutral"}`} />
            {chip.label}
            <b>{number(chip.count ?? 0)}</b>
          </button>
        ))}
      </div>
      <div className="subject-toolbar subject-toolbar-actions">
        <Space>
          <Button
            icon={<ReloadOutlined />}
            onClick={() => void data.reload()}
            aria-label="刷新主体列表"
          />
          <Popconfirm
            title={`补查 ${targetCount} 家主体？`}
            description="将新建一个补查任务并消耗查询额度；原始结果会完整保留。"
            onConfirm={() => void retry(selected.length ? selected.map(String) : undefined)}
            disabled={running || busy || targetCount === 0}
          >
            <Button
              type="primary"
              disabled={running || busy || targetCount === 0}
              loading={busy}
            >
              {selected.length
                ? `补查所选 ${selected.length} 家`
                : `一键补查未查到的主体（${number(targetCount)} 家）`}
            </Button>
          </Popconfirm>
        </Space>
      </div>
      <p className="table-inline-note">
        {selected.length ? `已跨页选择 ${selected.length} 家主体。` : ""}
        补查会新建任务并保留原始结果。
      </p>
      {data.error && (
        <LoadError message={data.error} retry={() => void data.reload()} />
      )}
      <TableFrame
        pagination={{
          current: page,
          pageSize: size,
          total,
          onChange: (next, nextSize) => {
            setPage(size === nextSize ? next : 1);
            setSize(nextSize);
          },
        }}
      >
        <Table<IcpCompany>
          rowKey="company_name"
          columns={columns}
          dataSource={rows}
          loading={data.loading}
          pagination={false}
          scroll={{ x: 900 }}
          rowSelection={{
            selectedRowKeys: selected,
            onChange: setSelected,
            preserveSelectedRowKeys: true,
            getCheckboxProps: () => ({ disabled: running }),
          }}
          locale={{
            emptyText: (
              <div className="table-empty">
                <p>当前筛选下暂无主体记录</p>
              </div>
            ),
          }}
        />
      </TableFrame>
    </>
  );
}

export function filterAndSortInvestments(
  investments: InvestmentRow[],
  {
    term = "",
    holdingFilter = "all",
    depthFilter = "all",
    sort = null,
  }: {
    term?: string;
    holdingFilter?: string;
    depthFilter?: string;
    sort?: SortState;
  } = {},
) {
  const normalizedTerm = term.trim().toLowerCase();
  const rows = investments.filter((row) => {
    if (
      normalizedTerm &&
      !`${row.parent_name} ${row.child_name} ${row.source}`
        .toLowerCase()
        .includes(normalizedTerm)
    )
      return false;
    if (holdingFilter !== "all") {
      if (holdingFilter === "unknown") {
        if (row.holding_percent != null) return false;
      } else {
        if (row.holding_percent == null) return false;
        const holding = Number(row.holding_percent);
        if (!Number.isFinite(holding)) return false;
        if (holdingFilter === "100" && holding < 100) return false;
        if (holdingFilter !== "100" && holding < Number(holdingFilter))
          return false;
      }
    }
    if (depthFilter !== "all") {
      if (depthFilter === "3" && row.depth < 3) return false;
      if (depthFilter !== "3" && row.depth !== Number(depthFilter))
        return false;
    }
    return true;
  });
  if (!sort) return rows;
  return [...rows].sort((a, b) => {
    if (sort.key === "holding_percent") {
      const left = a.holding_percent == null ? null : Number(a.holding_percent);
      const right = b.holding_percent == null ? null : Number(b.holding_percent);
      if (left === null && right === null) return 0;
      if (left === null) return 1;
      if (right === null) return -1;
      return sort.order === "descend" ? right - left : left - right;
    }
    if (sort.key === "depth") {
      const left = Number(a.depth ?? 0);
      const right = Number(b.depth ?? 0);
      return sort.order === "descend" ? right - left : left - right;
    }
    const left = String(a[sort.key as keyof InvestmentRow] ?? "");
    const right = String(b[sort.key as keyof InvestmentRow] ?? "");
    const result = left.localeCompare(right, "zh-CN");
    return sort.order === "descend" ? -result : result;
  });
}

export function CollectionResults({
  query,
  onRetry,
  onNewScan,
}: {
  query: QueryView;
  onRetry: (run: Run) => void;
  onNewScan: (seed: ScanSeed) => void;
}) {
  const [tab, setTab] = useState("icp");
  const [tree, setTree] = useState(false);
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(20);
  const [selectedRows, setSelectedRows] = useState<Key[]>([]);
  const domains = useMemo(
    () => [
      ...new Set(
        query.icp_records
          .filter((row) => selectedRows.includes(icpRowKey(row)))
          .map((row) => row.domain)
          .filter(Boolean),
      ),
    ],
    [query.icp_records, selectedRows],
  );
  const [icpKeyword, setIcpKeyword] = useState("");
  const [investKeyword, setInvestKeyword] = useState("");
  const [holdingFilter, setHoldingFilter] = useState("all");
  const [depthFilter, setDepthFilter] = useState("all");
  const [icpSort, setIcpSort] = useState<SortState>(null);
  const [investSort, setInvestSort] = useState<SortState>(null);
  const icpTerm = useDebounce(icpKeyword, 150).trim().toLowerCase();
  const investTerm = useDebounce(investKeyword, 150).trim().toLowerCase();
  const initialTab = useRef(true);

  // Show the tab that actually has data instead of an empty ICP table on a
  // task whose enterprise results arrived first.
  useEffect(() => {
    if (!initialTab.current) return;
    if (!query.icp_records.length && query.investments.length) {
      setTab("investment");
      initialTab.current = false;
    } else if (query.icp_records.length || query.investments.length) {
      initialTab.current = false;
    }
  }, [query.icp_records.length, query.investments.length]);

  const filteredIcp = useMemo(() => {
    const rows = query.icp_records.filter((row) => {
      if (!icpTerm) return true;
      return [
        row.domain,
        row.unit_name,
        row.main_licence,
        row.service_licence,
        row.nature_name,
      ]
        .join(" ")
        .toLowerCase()
        .includes(icpTerm);
    });
    if (!icpSort) return rows;
    return [...rows].sort((a, b) => {
      const left = String(a[icpSort.key as keyof IcpRow] ?? "");
      const right = String(b[icpSort.key as keyof IcpRow] ?? "");
      const result = left.localeCompare(right, "zh-CN");
      return icpSort.order === "descend" ? -result : result;
    });
  }, [query.icp_records, icpTerm, icpSort]);

  const filteredInvestments = useMemo(
    () =>
      filterAndSortInvestments(query.investments, {
        term: investTerm,
        holdingFilter,
        depthFilter,
        sort: investSort,
      }),
    [query.investments, investTerm, holdingFilter, depthFilter, investSort],
  );

  const unknownHoldingCount = useMemo(
    () =>
      query.unknown_holding_percent_count ??
      query.investments.filter((row) => row.holding_percent == null).length,
    [query.unknown_holding_percent_count, query.investments],
  );

  const treeData = useMemo(
    () => (tree ? investmentTree(filteredInvestments) : []),
    [tree, filteredInvestments],
  );
  const investments: TableProps<InvestmentRow>["columns"] = [
    {
      title: tree ? "被投企业 / 股权层级" : "投资方",
      dataIndex: tree ? "child_name" : "parent_name",
      key: tree ? "child_name" : "parent_name",
      width: 270,
      sorter: !tree,
      sortOrder:
        investSort?.key === (tree ? "child_name" : "parent_name")
          ? investSort.order
          : null,
      render: (value: string) => <CopyCell value={value} />,
    },
    {
      title: tree ? "投资方" : "被投企业",
      dataIndex: tree ? "parent_name" : "child_name",
      key: tree ? "parent_name" : "child_name",
      width: 270,
      sorter: !tree,
      sortOrder:
        investSort?.key === (tree ? "parent_name" : "child_name")
          ? investSort.order
          : null,
      render: (value: string) => <CopyCell value={value} />,
    },
    {
      title: "直接持股",
      dataIndex: "holding_percent",
      key: "holding_percent",
      width: 108,
      align: "right",
      sorter: !tree,
      sortOrder: investSort?.key === "holding_percent" ? investSort.order : null,
      render: (value: number | string | null) => (
        <span className={value == null ? "secondary" : "numeric"}>
          {formatHoldingPercent(value)}
        </span>
      ),
    },
    {
      title: "深度",
      dataIndex: "depth",
      key: "depth",
      width: 80,
      align: "right",
      sorter: !tree,
      sortOrder: investSort?.key === "depth" ? investSort.order : null,
      render: (value: number) => <span className="numeric">{value} 层</span>,
    },
    {
      title: "来源",
      dataIndex: "source",
      key: "source",
      width: 120,
      render: (value: string) => (
        <span className="soft-label">{sourceTags(value).join("、")}</span>
      ),
    },
  ];
  const records: TableProps<IcpRow>["columns"] = [
    {
      title: "域名 / 地址",
      dataIndex: "domain",
      key: "domain",
      width: 170,
      sorter: true,
      sortOrder: icpSort?.key === "domain" ? icpSort.order : null,
      render: (value: string) => <CopyCell value={value} mono />,
    },
    {
      title: "主办单位",
      dataIndex: "unit_name",
      key: "unit_name",
      width: 210,
      sorter: true,
      sortOrder: icpSort?.key === "unit_name" ? icpSort.order : null,
      render: (value: string) => <CopyCell value={value} />,
    },
    {
      title: "主体备案号",
      dataIndex: "main_licence",
      key: "main_licence",
      width: 145,
      sorter: true,
      sortOrder: icpSort?.key === "main_licence" ? icpSort.order : null,
      render: (value: string) => <CopyCell value={value} mono />,
    },
    {
      title: "服务备案号",
      dataIndex: "service_licence",
      key: "service_licence",
      width: 145,
      sorter: true,
      sortOrder: icpSort?.key === "service_licence" ? icpSort.order : null,
      render: (value: string) => <CopyCell value={value} mono />,
    },
    { title: "单位性质", dataIndex: "nature_name", width: 90 },
    {
      title: "更新时间",
      dataIndex: "update_time",
      key: "update_time",
      width: 110,
      sorter: true,
      sortOrder: icpSort?.key === "update_time" ? icpSort.order : null,
      render: (value: string) => (
        <Tooltip title={value}>
          <span className="secondary numeric">
            {value?.slice(0, 10) || "—"}
          </span>
        </Tooltip>
      ),
    },
  ];
  const total =
    tab === "icp"
      ? filteredIcp.length
      : tree
        ? treeData.length
        : filteredInvestments.length;
  const paged =
    tab === "icp"
      ? filteredIcp.slice((page - 1) * size, page * size)
      : tree
        ? treeData.slice((page - 1) * size, page * size)
        : filteredInvestments.slice((page - 1) * size, page * size);
  const icpEmpty = tab === "icp" && !filteredIcp.length;
  const missingDomains = domains.length > 200;
  return (
    <section className="panel result-panel">
      <Tabs
        activeKey={tab}
        onChange={(next) => {
          setTab(next);
          setPage(1);
        }}
        items={[
          {
            key: "icp",
            label: (
              <>
                ICP备案{" "}
                <span className="tab-count">{query.icp_records.length}</span>
              </>
            ),
          },
          {
            key: "investment",
            label: (
              <>
                企业与股权{" "}
                <span className="tab-count">{query.investments.length}</span>
              </>
            ),
          },
          { key: "subjects", label: "主体状态与补查" },
        ]}
      />
      {tab === "subjects" ? (
        <IcpCompanies run={query.run} onRetry={onRetry} />
      ) : (
        <>
          <div className="table-toolbar result-toolbar">
            <div className="toolbar-filters">
              {tab === "icp" ? (
                <>
                  <Input
                    allowClear
                    prefix={<SearchOutlined />}
                    aria-label="搜索 ICP 备案"
                    placeholder="搜索域名、主办单位、备案号"
                    value={icpKeyword}
                    onChange={(event) => {
                      setIcpKeyword(event.target.value);
                      setPage(1);
                    }}
                  />
                  <span className="secondary toolbar-hint">
                    已加载 {filteredIcp.length} /{" "}
                    {query.icp_records.length} 条
                  </span>
                </>
              ) : (
                <>
                  <Input
                    allowClear
                    prefix={<SearchOutlined />}
                    aria-label="搜索企业与股权"
                    placeholder="搜索企业名称或来源"
                    value={investKeyword}
                    onChange={(event) => {
                      setInvestKeyword(event.target.value);
                      setPage(1);
                    }}
                  />
                  <Select
                    aria-label="持股范围"
                    value={holdingFilter}
                    options={[
                      { label: "全部持股", value: "all" },
                      { label: "≥20%", value: "20" },
                      { label: "≥51%", value: "51" },
                      { label: "全资 100%", value: "100" },
                      { label: "比例未知", value: "unknown" },
                    ]}
                    onChange={(value) => {
                      setHoldingFilter(value);
                      setPage(1);
                    }}
                  />
                  <Select
                    aria-label="穿透深度"
                    value={depthFilter}
                    options={[
                      { label: "全部深度", value: "all" },
                      { label: "1 层", value: "1" },
                      { label: "2 层", value: "2" },
                      { label: "≥3 层", value: "3" },
                    ]}
                    onChange={(value) => {
                      setDepthFilter(value);
                      setPage(1);
                    }}
                  />
                  <Segmented
                    options={[
                      { label: "列表", value: false },
                      { label: "树形层级", value: true },
                    ]}
                    value={tree}
                    onChange={(value) => {
                      setTree(value as boolean);
                      setPage(1);
                    }}
                  />
                  {unknownHoldingCount > 0 && (
                    <span className="secondary toolbar-hint">
                      含比例未知 {number(unknownHoldingCount)} 条
                    </span>
                  )}
                </>
              )}
            </div>
            {tab === "icp" ? (
              <Tooltip
                title={
                  missingDomains
                    ? `已选 ${domains.length} 个域名，单次最多 200 个`
                    : undefined
                }
              >
                <Button
                  type="primary"
                  disabled={!domains.length || missingDomains}
                  icon={<ArrowRightOutlined />}
                  onClick={() =>
                    onNewScan({ kind: "subdomain", domains: domains.map(String) })
                  }
                >
                  送入子域名扫描（{domains.length}）
                </Button>
              </Tooltip>
            ) : null}
          </div>
          {tab === "icp" && domains.length > 0 && (
            <div className={`selection-hint${missingDomains ? " over" : ""}`}>
              <span>
                已选 <b>{domains.length}</b> 个域名 · 上限 200
                {missingDomains ? "，请减少后再送扫" : ""}
              </span>
              <Button
                type="link"
                size="small"
                onClick={() => setSelectedRows([])}
              >
                清空选择
              </Button>
            </div>
          )}
          {icpEmpty ? (
            <div className="table-empty icp-empty">
              <p>
                {icpTerm
                  ? "当前搜索条件暂无 ICP 记录。"
                  : "ICP 暂无可展示记录。"}
              </p>
              {query.investments.length > 0 && (
                <Button
                  type="link"
                  onClick={() => {
                    setTab("investment");
                    setPage(1);
                  }}
                >
                  企业与股权已有 {number(query.investments.length)} 条，查看股权结果 →
                </Button>
              )}
            </div>
          ) : (
            <TableFrame
              pagination={{
                current: page,
                pageSize: size,
                total,
                onChange: (next, nextSize) => {
                  setPage(size === nextSize ? next : 1);
                  setSize(nextSize);
                },
              }}
            >
              {tab === "icp" ? (
                <Table<IcpRow>
                  key="icp-records"
                  rowKey={icpRowKey}
                  columns={records}
                  dataSource={paged as IcpRow[]}
                  pagination={false}
                  scroll={{ x: 900 }}
                  onChange={(_, __, sorter) => {
                    const active = Array.isArray(sorter) ? sorter[0] : sorter;
                    setIcpSort(
                      active?.order
                        ? {
                            key: String(active.columnKey),
                            order: active.order,
                          }
                        : null,
                    );
                    setPage(1);
                  }}
                  rowSelection={{
                    selectedRowKeys: selectedRows,
                    onChange: setSelectedRows,
                    preserveSelectedRowKeys: true,
                  }}
                />
              ) : (
                <Table<InvestmentRow>
                  key={tree ? "investment-tree" : "investment-records"}
                  rowKey={(row) =>
                    "key" in row
                      ? String(row.key)
                      : [
                          row.parent_name,
                          row.child_name,
                          row.depth,
                          row.holding_percent ?? "unknown",
                        ].join("\0")
                  }
                  columns={investments}
                  dataSource={paged as InvestmentRow[]}
                  pagination={false}
                  scroll={{ x: 860 }}
                  onChange={(_, __, sorter) => {
                    const active = Array.isArray(sorter) ? sorter[0] : sorter;
                    setInvestSort(
                      active?.order
                        ? {
                            key: String(active.columnKey),
                            order: active.order,
                          }
                        : null,
                    );
                    setPage(1);
                  }}
                />
              )}
            </TableFrame>
          )}
        </>
      )}
    </section>
  );
}
