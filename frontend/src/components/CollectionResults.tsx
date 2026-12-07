import { useMemo, useState } from "react";
import type { Key } from "react";
import { App, Button, Segmented, Space, Table, Tabs, Tooltip } from "antd";
import type { TableProps } from "antd";
import { ArrowRightOutlined, ReloadOutlined } from "@ant-design/icons";
import { getIcpCompanies, retryIcpCompanies } from "../api";
import { CopyCell, LoadError, Pill, errorText, isTerminal, number } from "./ui";
import { TableFrame } from "./TableFrame";
import { formatPercent, sourceTags } from "../formatters";
import { useDebounce, useResource } from "../hooks/useResource";
import type {
  IcpCompany,
  IcpRow,
  InvestmentRow,
  QueryView,
  Run,
} from "../types";
import type { ScanSeed } from "./NewScanDrawer";

type TreeRow = InvestmentRow & { key: string; children?: TreeRow[] };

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

function IcpCompanies({
  run,
  onRetry,
}: {
  run: Run;
  onRetry: (run: Run) => void;
}) {
  const { message } = App.useApp();
  const [view, setView] = useState("all");
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(20);
  const [selected, setSelected] = useState<Key[]>([]);
  const [busy, setBusy] = useState(false);
  const progress = useDebounce(run.progress, 1500);
  const data = useResource(
    () => getIcpCompanies(run.id, view, page, size),
    [run.id, run.status, progress, view, page, size],
  );
  const counts = data.data?.counts;
  const running = !isTerminal(run.status);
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
  const columns: TableProps<IcpCompany>["columns"] = [
    {
      title: "公司主体",
      dataIndex: "company_name",
      width: 300,
      render: (value: string) => <CopyCell value={value} />,
    },
    {
      title: "核验状态",
      width: 145,
      render: (_, row) => (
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
          {row.status === "complete"
            ? row.record_count
              ? "有备案"
              : "明确无备案"
            : row.status === "incomplete"
              ? "不完整"
              : row.status === "unknown"
                ? "历史待核验"
                : row.status === "running"
                  ? "查询中"
                  : "排队查询中"}
        </Pill>
      ),
    },
    {
      title: "已获取 / 官网 total",
      width: 160,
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
      ellipsis: true,
      render: (value: string, row) => (
        <Tooltip title={value}>
          <span className="secondary">
            {value ||
              (row.status === "complete"
                ? row.from_cache
                  ? "完整缓存，已核对总数"
                  : "已核对官网 total"
                : "等待完整性核验")}
          </span>
        </Tooltip>
      ),
    },
    {
      title: "操作",
      width: 90,
      render: (_, row) => (
        <Button
          type="link"
          size="small"
          disabled={running || busy}
          onClick={() => void retry([row.company_name])}
        >
          补查
        </Button>
      ),
    },
  ];
  return (
    <>
      <div className="subject-counts">
        <Pill tone="success">
          有备案 {number(counts?.complete_state_count)}
        </Pill>
        <Pill>
          明确无备案 {number(counts?.zero_state_count ?? counts?.empty_count)}
        </Pill>
        <Pill tone="info">
          排队查询中 {number(counts?.pending_state_count)}
        </Pill>
        <Pill tone="warning">不完整 {number(counts?.failed_state_count)}</Pill>
        <Pill>历史待核验 {number(counts?.unknown_state_count)}</Pill>
      </div>
      <div className="table-toolbar">
        <Segmented
          value={view}
          options={[
            { label: "全部主体", value: "all" },
            { label: "未查到", value: "missing" },
            { label: "待补查", value: "pending" },
            { label: "无备案", value: "empty" },
          ]}
          onChange={(value) => {
            setView(value);
            setPage(1);
            setSelected([]);
          }}
        />
        <Space>
          <Button
            icon={<ReloadOutlined />}
            onClick={() => void data.reload()}
            aria-label="刷新主体列表"
          />
          <Button
            type="primary"
            disabled={running}
            loading={busy}
            onClick={() =>
              void retry(selected.length ? selected.map(String) : undefined)
            }
          >
            {selected.length
              ? `补查所选 ${selected.length} 家`
              : "一键补查未查到的主体"}
          </Button>
        </Space>
      </div>
      <p className="table-inline-note">
        {selected.length ? `已跨页选择 ${selected.length} 家主体。` : ""}
        补查另建任务，保留原始结果；“明确无备案”仅指完整查询返回 0 条。
      </p>
      {data.error && (
        <LoadError message={data.error} retry={() => void data.reload()} />
      )}
      <TableFrame
        pagination={{
          current: page,
          pageSize: size,
          total: data.data?.total ?? 0,
          onChange: (next, nextSize) => {
            setPage(size === nextSize ? next : 1);
            setSize(nextSize);
          },
        }}
      >
        <Table<IcpCompany>
          rowKey="company_name"
          columns={columns}
          dataSource={data.data?.items ?? []}
          loading={data.loading}
          pagination={false}
          scroll={{ x: 980 }}
          rowSelection={{
            selectedRowKeys: selected,
            onChange: setSelected,
            preserveSelectedRowKeys: true,
            getCheckboxProps: () => ({ disabled: running }),
          }}
        />
      </TableFrame>
    </>
  );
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
  const [domains, setDomains] = useState<Key[]>([]);
  const treeData = useMemo(
    () => (tree ? investmentTree(query.investments) : []),
    [tree, query.investments],
  );
  const investments: TableProps<InvestmentRow>["columns"] = [
    {
      title: tree ? "被投企业 / 股权层级" : "投资方",
      dataIndex: tree ? "child_name" : "parent_name",
      width: 300,
      render: (value: string) => <CopyCell value={value} />,
    },
    {
      title: tree ? "投资方" : "被投企业",
      dataIndex: tree ? "parent_name" : "child_name",
      width: 300,
      render: (value: string) => <CopyCell value={value} />,
    },
    {
      title: "直接持股",
      dataIndex: "holding_percent",
      width: 110,
      align: "right",
      render: (value: number | string | null) => (
        <span className="numeric">{formatPercent(value)}</span>
      ),
    },
    {
      title: "深度",
      dataIndex: "depth",
      width: 90,
      align: "right",
      render: (value: number) => <span className="numeric">{value} 层</span>,
    },
    {
      title: "来源",
      dataIndex: "source",
      width: 130,
      render: (value: string) => (
        <span className="soft-label">{sourceTags(value).join("、")}</span>
      ),
    },
  ];
  const records: TableProps<IcpRow>["columns"] = [
    {
      title: "域名",
      dataIndex: "domain",
      width: 200,
      render: (value: string) => <CopyCell value={value} mono />,
    },
    {
      title: "主办单位",
      dataIndex: "unit_name",
      width: 250,
      render: (value: string) => <CopyCell value={value} />,
    },
    {
      title: "主体备案号",
      dataIndex: "main_licence",
      width: 195,
      render: (value: string) => <CopyCell value={value} mono />,
    },
    {
      title: "服务备案号",
      dataIndex: "service_licence",
      width: 200,
      render: (value: string) => <CopyCell value={value} mono />,
    },
    { title: "单位性质", dataIndex: "nature_name", width: 110 },
    {
      title: "更新时间",
      dataIndex: "update_time",
      width: 130,
      render: (value: string) => (
        <Tooltip title={value}>
          <span className="secondary numeric">
            {value?.slice(0, 10) || "—"}
          </span>
        </Tooltip>
      ),
    },
  ];
  const rows =
    tab === "icp" ? query.icp_records : tree ? treeData : query.investments;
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
          <div className="table-toolbar">
            <span className="secondary">
              {tab === "icp"
                ? "备案完整性以主体状态与官网 total 核对为准"
                : "每条关系保留直接持股比例与穿透深度"}
            </span>
            {tab === "icp" ? (
              <Button
                type="primary"
                disabled={!domains.length || domains.length > 200}
                icon={<ArrowRightOutlined />}
                onClick={() =>
                  onNewScan({ kind: "subdomain", domains: domains.map(String) })
                }
              >
                将所选 {domains.length} 个域名送入子域名扫描
              </Button>
            ) : (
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
            )}
          </div>
          <TableFrame
            pagination={{
              current: page,
              pageSize: size,
              total: rows.length,
              onChange: (next, nextSize) => {
                setPage(size === nextSize ? next : 1);
                setSize(nextSize);
              },
            }}
          >
            {tab === "icp" ? (
              <Table<IcpRow>
                rowKey={(row) =>
                  [row.domain, row.unit_name, row.service_licence].join("\0")
                }
                columns={records}
                dataSource={query.icp_records.slice(
                  (page - 1) * size,
                  page * size,
                )}
                pagination={false}
                scroll={{ x: 1120 }}
                rowSelection={{
                  selectedRowKeys: query.icp_records
                    .filter((row) => domains.includes(row.domain))
                    .map((row) =>
                      [row.domain, row.unit_name, row.service_licence].join(
                        "\0",
                      ),
                    ),
                  onChange: (_, selectedRows) =>
                    setDomains([
                      ...new Set(
                        selectedRows.map((row) => row.domain).filter(Boolean),
                      ),
                    ]),
                  preserveSelectedRowKeys: true,
                }}
              />
            ) : (
              <Table<InvestmentRow>
                rowKey={(row) =>
                  "key" in row
                    ? String(row.key)
                    : [
                        row.parent_name,
                        row.child_name,
                        row.depth,
                        row.holding_percent,
                      ].join("\0")
                }
                columns={investments}
                dataSource={(tree ? treeData : query.investments).slice(
                  (page - 1) * size,
                  page * size,
                )}
                pagination={false}
                scroll={{ x: 960 }}
              />
            )}
          </TableFrame>
        </>
      )}
    </section>
  );
}
