import { useMemo, useState } from "react";
import type { Key } from "react";
import {
  App,
  Button,
  Drawer,
  Form,
  Input,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Switch,
  Table,
  Tooltip,
} from "antd";
import type { TableProps } from "antd";
import {
  DeleteOutlined,
  EditOutlined,
  ExperimentOutlined,
  ImportOutlined,
  PlusOutlined,
  ReloadOutlined,
  SearchOutlined,
} from "@ant-design/icons";
import {
  cleanupProxyPool,
  createManualProxy,
  deleteManualProxies,
  deleteManualProxy,
  deleteProxyPoolNode,
  deleteProxyPoolNodes,
  getSettings,
  getProxySources,
  importManualProxies,
  listProxyPool,
  testManualProxy,
  toggleManualProxy,
  updateManualProxy,
} from "../api";
import { CopyCell, LoadError, Pill, errorText, number } from "./ui";
import { TableFrame } from "./TableFrame";
import { formatDate } from "../formatters";
import { useDebounce, useResource } from "../hooks/useResource";
import type { ManualProxy, ProxyInventoryMode, ProxyPoolNode } from "../types";

type NodeRow =
  | { origin: "manual"; node: ManualProxy; id: string }
  | { origin: "pool"; node: ProxyPoolNode; id: string };

export function parseProxyImport(content: string) {
  let lines: string[] = [];
  try {
    if (content.trim().startsWith("[") || content.trim().startsWith("{")) {
      const parsed = JSON.parse(content);
      const items = Array.isArray(parsed)
        ? parsed
        : (parsed.proxies ?? parsed.items);
      if (!Array.isArray(items))
        return {
          valid: 0,
          duplicates: 0,
          invalid: 1,
          error: "JSON 应为代理字符串数组，或包含 proxies / items 的对象",
        };
      lines = items.map((item) =>
        typeof item === "string" ? item : (item.proxy_url ?? item.url ?? ""),
      );
    } else
      lines = content
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith("#"));
  } catch {
    return {
      valid: 0,
      duplicates: 0,
      invalid: 1,
      error: "JSON 格式无效，请检查括号与引号",
    };
  }
  let invalid = 0;
  let duplicates = 0;
  const seen = new Set<string>();
  for (const line of lines) {
    try {
      const url = new URL(line.includes("://") ? line : `http://${line}`);
      if (
        !["http:", "https:", "socks4:", "socks5:", "socks5h:"].includes(
          url.protocol,
        ) ||
        !url.hostname ||
        url.search ||
        url.hash ||
        !(url.port || /:\d+\/?$/.test(line)) ||
        (url.pathname !== "/" && url.pathname !== "")
      )
        throw new Error();
      if (seen.has(url.href)) duplicates++;
      else seen.add(url.href);
    } catch {
      invalid++;
    }
  }
  return { valid: seen.size, duplicates, invalid, error: undefined };
}

function ProxyEditor({
  node,
  onClose,
  onSaved,
}: {
  node?: ManualProxy;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { message } = App.useApp();
  const [form] = Form.useForm();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const submit = async (values: { proxy_url: string; enabled: boolean }) => {
    setBusy(true);
    setError(undefined);
    try {
      if (node)
        await updateManualProxy(
          node.id,
          values.proxy_url.trim(),
          values.enabled,
        );
      else await createManualProxy(values.proxy_url.trim(), values.enabled);
      message.success(
        node ? "入口已更新，请重新检测" : "入口已添加，检测通过后可用于查询",
      );
      onSaved();
      onClose();
    } catch (error) {
      setError(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Drawer
      title={node ? "编辑手动入口" : "新增代理入口"}
      open
      size={480}
      onClose={onClose}
    >
      <div className="drawer-intro">
        <h2>{node ? "替换地址与凭证" : "连接一个可用出口"}</h2>
        <p>
          {node
            ? "保存后需重新检测；已保存密码不回显。"
            : "手动入口与持久池分别管理，查询时合并准入。"}
        </p>
      </div>
      {node && (
        <div className="configuration-budget">
          <strong className="mono">
            {node.scheme}://{node.host}:{node.port}
          </strong>
          <p>已有认证：{node.has_password ? "已配置" : "无"}</p>
        </div>
      )}
      <Form
        layout="vertical"
        form={form}
        onFinish={submit}
        initialValues={{ enabled: node?.enabled ?? true }}
        requiredMark={false}
      >
        <Form.Item
          name="proxy_url"
          label="代理地址"
          extra="包含协议、主机与端口；需要认证时可输入 username:password@host。"
          rules={[
            { required: true, message: "请输入代理地址" },
            {
              validator: (_, value) => {
                const parsed = parseProxyImport(value ?? "");
                if (!value || (parsed.valid === 1 && parsed.invalid === 0))
                  return Promise.resolve();
                return Promise.reject(
                  new Error("请输入一个有效的 HTTP / HTTPS / SOCKS 代理地址"),
                );
              },
            },
          ]}
        >
          <Input.Password
            autoComplete="new-password"
            placeholder="http://host:8080"
          />
        </Form.Item>
        <Form.Item name="enabled" valuePropName="checked" label="用户启用意图">
          <Switch />
        </Form.Item>
        {error && (
          <div role="alert" className="field-error">
            {error}
          </div>
        )}
        <div className="drawer-sticky-actions">
          <Button onClick={onClose}>取消</Button>
          <Button type="primary" htmlType="submit" loading={busy}>
            保存入口
          </Button>
        </div>
      </Form>
    </Drawer>
  );
}

function ProxyImport({
  onClose,
  onSaved,
}: {
  onClose: () => void;
  onSaved: () => void;
}) {
  const [content, setContent] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string>();
  const [onlyHealthy, setOnlyHealthy] = useState(true);
  const preview = useMemo(() => parseProxyImport(content), [content]);
  const submit = async () => {
    setBusy(true);
    try {
      const result = await importManualProxies(content, onlyHealthy);
      setFeedback(
        `已添加 ${result.added}，已存在 ${result.duplicates}，无效 ${result.invalid}${"failed" in result ? `，测活未通过 ${result.failed ?? 0}` : ""}。${result.errors
          .map((item) => `第 ${item.line} 行：${item.detail}`)
          .slice(0, 5)
          .join("；")}`,
      );
      setContent("");
      onSaved();
    } catch (error) {
      setFeedback(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Drawer title="批量导入手动引导入口" open size={560} onClose={onClose}>
      <div className="drawer-intro">
        <h2>TXT 或 JSON，一次整理入池</h2>
        <p>每批最多 1,000 条。重复入口不会覆盖已有凭证。</p>
      </div>
      <label className="file-import">
        <ImportOutlined /> 选择 TXT / JSON 文件
        <input
          type="file"
          accept=".txt,.json"
          onChange={async (event) => {
            const file = event.target.files?.[0];
            if (!file) return;
            if (file.size > 1000000) {
              setFeedback("文件超过 1 MB 上限");
              return;
            }
            try {
              setContent(await file.text());
            } catch {
              setFeedback("读取文件失败");
            }
          }}
        />
      </label>
      <Input.TextArea
        rows={12}
        className="mono"
        value={content}
        maxLength={1000000}
        onChange={(event) => setContent(event.target.value)}
        aria-label="代理导入内容"
        placeholder={
          'http://host:8080\nsocks5://host:1080\n或 ["http://host:8080"]'
        }
      />
      <div className="import-preview">
        <Pill tone="success">格式有效 {preview.valid}</Pill>
        <Pill>重复 {preview.duplicates}</Pill>
        <Pill tone={preview.invalid ? "warning" : "neutral"}>
          无效 {preview.invalid}
        </Pill>
      </div>
      {preview.error && <p className="field-error">{preview.error}</p>}
      {feedback && (
        <div className="configuration-budget" role="status">
          {feedback}
        </div>
      )}
      <p className="field-help">
        预览只检查格式；测活通过后自动准入，失败候选进入冷却记录。凭证不写入浏览器存储。
      </p>
      <Space>
        <Switch checked={onlyHealthy} onChange={setOnlyHealthy} />
        仅保留测通节点
      </Space>
      <div className="drawer-sticky-actions">
        <Button onClick={onClose}>关闭</Button>
        <Button
          type="primary"
          loading={busy}
          disabled={
            !preview.valid ||
            preview.valid + preview.invalid + preview.duplicates > 1000
          }
          onClick={() => void submit()}
        >
          导入到手动入口
        </Button>
      </div>
    </Drawer>
  );
}

export function ProxyNodes({
  onHealthChange,
  onInventory,
  refreshKey,
  inventoryEnabled,
}: {
  onHealthChange: () => void;
  onInventory: (mode: ProxyInventoryMode) => void;
  refreshKey: number;
  inventoryEnabled: boolean;
}) {
  const { message } = App.useApp();
  const [origin, setOrigin] = useState<"pool" | "manual">("pool");
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(20);
  const [filters, setFilters] = useState({
    source: "",
    protocol: "",
    region: "",
    capability: "",
    status: "",
  });
  const [keyword, setKeyword] = useState("");
  const term = useDebounce(keyword);
  const [selected, setSelected] = useState<Key[]>([]);
  const [editing, setEditing] = useState<ManualProxy | "new">();
  const [importing, setImporting] = useState(false);
  const [busy, setBusy] = useState<string>();
  const pool = useResource(
    () =>
      origin === "pool"
        ? listProxyPool({
            ...filters,
            keyword: term,
            limit: size,
            offset: (page - 1) * size,
          })
        : Promise.resolve(null),
    [origin, page, size, filters, term, refreshKey],
  );
  const manual = useResource(getSettings, [refreshKey]);
  const sourceCatalog = useResource(getProxySources);
  const manualRows = (manual.data?.manual_proxies ?? [])
    .filter(
      (node) =>
        (!filters.protocol || node.scheme === filters.protocol) &&
        (!filters.status || node.status === filters.status) &&
        `${node.host}:${node.port}`.includes(term),
    )
    .sort(
      (a, b) =>
        Number(!["ok", "ready"].includes(a.status)) -
          Number(!["ok", "ready"].includes(b.status)) ||
        (a.latency_ms ?? Infinity) - (b.latency_ms ?? Infinity),
    );
  const failedManualIds = (manual.data?.manual_proxies ?? [])
    .filter((node) => ["dead", "error"].includes(node.status))
    .map((node) => node.id);
  const rows: NodeRow[] =
    origin === "pool"
      ? (pool.data?.items ?? []).map((node) => ({
          origin: "pool",
          node,
          id: node.id,
        }))
      : manualRows
          .slice((page - 1) * size, page * size)
          .map((node) => ({ origin: "manual", node, id: node.id }));
  const total = origin === "pool" ? (pool.data?.total ?? 0) : manualRows.length;
  const refresh = () => {
    void pool.reload();
    void manual.reload();
    onHealthChange();
  };
  const operate = async (
    key: string,
    action: () => Promise<unknown>,
    success: string,
  ) => {
    setBusy(key);
    try {
      await action();
      message.success(success);
      refresh();
    } catch (error) {
      message.error(errorText(error));
    } finally {
      setBusy(undefined);
    }
  };
  const probe = async (ids: string[]) => {
    setBusy("probe");
    try {
      let ok = 0;
      let failed = 0;
      for (const id of ids) {
        try {
          await testManualProxy(id);
          ok++;
        } catch {
          failed++;
        }
      }
      message.info(`检测所选 ${ids.length} 条：通过 ${ok}，未通过 ${failed}`);
      refresh();
    } catch (error) {
      message.error(errorText(error));
    } finally {
      setBusy(undefined);
    }
  };
  const changeFilter = (key: string, value: string) => {
    setFilters({ ...filters, [key]: value });
    setPage(1);
    setSelected([]);
  };
  const columns: TableProps<NodeRow>["columns"] = [
    {
      title: "代理地址",
      width: 200,
      render: (_, row) => (
        <div>
          <CopyCell
            displayValue={
              row.origin === "pool"
                ? row.node.url.replace(/^[a-z0-9]+:\/\//i, "")
                : `${row.node.host}:${row.node.port}`
            }
            value={
              row.origin === "pool"
                ? row.node.url
                : `${row.node.scheme}://${row.node.host}:${row.node.port}`
            }
            mono
          />
          <small className="block muted">
            {row.origin === "pool"
              ? row.node.has_credentials
                ? "已配置认证"
                : "无认证"
              : row.node.has_password
                ? "已配置认证"
                : "无认证"}
          </small>
        </div>
      ),
    },
    {
      title: "协议",
      width: 75,
      render: (_, row) => (
        <span className="soft-label mono">{row.node.scheme.toUpperCase()}</span>
      ),
    },
    {
      title: "来源 / 地区",
      width: 165,
      render: (_, row) =>
        row.origin === "pool" ? (
          <div>
            <Tooltip title={row.node.sources?.join(" · ") || row.node.source}>
              <span className="secondary truncate">
                {sourceCatalog.data?.items.find(
                  (source) => source.id === row.node.source,
                )?.label ?? row.node.source}
              </span>
            </Tooltip>
            <small className="block muted">
              {row.node.region === "cn"
                ? "中国大陆"
                : row.node.region === "overseas"
                  ? "海外"
                  : "地区未知"}
            </small>
          </div>
        ) : (
          <span className="secondary">手动配置入口</span>
        ),
    },
    {
      title: "能力",
      width: 165,
      render: (_, row) =>
        row.origin === "pool" ? (
          <div className="source-labels proxy-capabilities">
            {row.node.capabilities?.global_ok && (
              <span className="soft-label">HTTPS</span>
            )}
            {row.node.capabilities?.icp_ok && (
              <span className="soft-label">ICP</span>
            )}
            {row.node.capabilities?.tyc_ok && (
              <span className="soft-label">天眼查</span>
            )}
            {!row.node.capabilities && <span className="muted">未提供</span>}
          </div>
        ) : (
          <div className="source-labels proxy-capabilities">
            {["ok", "ready"].includes(row.node.status) && (
              <span className="soft-label">ICP</span>
            )}
            {row.node.tyc_ok ? (
              <span className="soft-label">天眼查</span>
            ) : (
              <span className="muted">
                {row.node.tyc_checked_at ? "天眼查未通过" : "天眼查待验证"}
              </span>
            )}
          </div>
        ),
    },
    {
      title: "状态",
      width: 100,
      render: (_, row) => (
        <Pill
          tone={
            ["active", "healthy", "ok"].includes(row.node.status)
              ? "success"
              : row.node.status === "dead"
                ? "danger"
                : ["cooling", "cooldown"].includes(row.node.status)
                  ? "warning"
                  : row.node.status === "probing"
                    ? "info"
                    : "neutral"
          }
          pulse={row.node.status === "probing"}
        >
          {(
            {
              active: "健康",
              healthy: "健康",
              ok: "健康",
              probing: "探测中",
              dead: "失效",
              configured: "未检测",
              cooling: "冷却中",
              cooldown: "冷却中",
              error: "异常",
            } as Record<string, string>
          )[row.node.status] ?? row.node.status}
        </Pill>
      ),
    },
    {
      title: "延迟",
      width: 85,
      align: "right",
      render: (_, row) => (
        <span className="mono">
          {number(row.node.latency_ms)}
          <small className="muted"> ms</small>
        </span>
      ),
    },
    {
      title: "失败",
      width: 55,
      align: "right",
      render: (_, row) => (
        <span className="numeric">
          {row.origin === "pool" ? row.node.fail_count : row.node.failure_count}
        </span>
      ),
    },
    {
      title: "最近检测",
      width: 110,
      render: (_, row) => (
        <Tooltip
          title={formatDate(
            row.origin === "pool"
              ? row.node.last_probe_at
              : row.node.last_tested_at,
          )}
        >
          <span className="muted numeric">
            {formatDate(
              row.origin === "pool"
                ? row.node.last_probe_at
                : row.node.last_tested_at,
            ).slice(5, 16)}
          </span>
        </Tooltip>
      ),
    },
    {
      title: "操作",
      width: origin === "manual" ? 180 : 65,
      fixed: "right",
      render: (_, row) => (
        <Space size={2}>
          {row.origin === "manual" && (
            <>
              <Switch
                size="small"
                checked={row.node.enabled}
                aria-label={`启用 ${row.node.host}`}
                disabled={!!busy}
                onChange={() =>
                  void operate(
                    row.id,
                    () => toggleManualProxy(row.id),
                    "启用意图已更新",
                  )
                }
              />
              <Button
                type="text"
                size="small"
                icon={<EditOutlined />}
                aria-label="编辑入口"
                onClick={() => setEditing(row.node)}
              />
            </>
          )}
          {row.origin === "manual" && (
            <Button
              type="text"
              size="small"
              loading={busy === row.id}
              disabled={!!busy}
              onClick={() =>
                void operate(row.id, () => testManualProxy(row.id), "检测通过")
              }
            >
              检测
            </Button>
          )}
          <Popconfirm
            title="删除此代理入口？"
            onConfirm={() =>
              operate(
                row.id,
                () =>
                  row.origin === "pool"
                    ? deleteProxyPoolNode(row.id)
                    : deleteManualProxy(row.id),
                "代理已删除",
              )
            }
          >
            <Button
              type="text"
              size="small"
              danger
              icon={<DeleteOutlined />}
              aria-label="删除代理"
              disabled={!!busy}
            />
          </Popconfirm>
        </Space>
      ),
    },
  ];
  return (
    <>
      <div className="table-toolbar">
        <Segmented
          value={origin}
          options={[
            { label: "持久代理池", value: "pool" },
            { label: "手动入口", value: "manual" },
          ]}
          onChange={(value) => {
            setOrigin(value as typeof origin);
            setPage(1);
            setSelected([]);
            setFilters({
              source: "",
              protocol: "",
              region: "",
              capability: "",
              status: "",
            });
          }}
        />
        <Space wrap>
          {origin === "manual" ? (
            <>
              <Button
                icon={<ImportOutlined />}
                onClick={() => setImporting(true)}
              >
                批量导入
              </Button>
              <Button
                type="primary"
                icon={<PlusOutlined />}
                onClick={() => setEditing("new")}
              >
                新增入口
              </Button>
            </>
          ) : (
            <>
              <Button
                aria-label="复查服务端清单已有节点"
                disabled={!inventoryEnabled}
                icon={<ExperimentOutlined />}
                onClick={() => onInventory("recheck")}
              >
                复查服务端清单已有节点
              </Button>
              <Button
                aria-label="新增服务端清单节点"
                disabled={!inventoryEnabled}
                type="primary"
                icon={<PlusOutlined />}
                onClick={() => onInventory("add")}
              >
                新增服务端清单节点
              </Button>
            </>
          )}
        </Space>
      </div>
      <div className="node-filters">
        <Input
          prefix={<SearchOutlined />}
          value={keyword}
          allowClear
          placeholder="搜索主机、地址或来源"
          aria-label="搜索代理"
          onChange={(event) => {
            setKeyword(event.target.value);
            setPage(1);
            setSelected([]);
          }}
        />
        {origin === "pool" && (
          <Select
            aria-label="代理来源"
            value={filters.source}
            options={[
              { label: "全部来源", value: "" },
              { label: "Hunter", value: "hunter" },
              { label: "手动导入", value: "manual" },
              ...(sourceCatalog.data?.items ?? [])
                .filter((source) => source.kind === "public_list")
                .map((source) => ({ label: source.label, value: source.id })),
            ]}
            onChange={(value) => changeFilter("source", value)}
          />
        )}
        <Select
          aria-label="代理协议"
          value={filters.protocol}
          options={[
            { label: "全部协议", value: "" },
            ...[
              "http",
              "https",
              ...(origin === "pool" ? ["socks4"] : []),
              "socks5",
              "socks5h",
            ].map((value) => ({ label: value.toUpperCase(), value })),
          ]}
          onChange={(value) => changeFilter("protocol", value)}
        />
        {origin === "pool" && (
          <>
            <Select
              aria-label="代理地区"
              value={filters.region}
              options={[
                { label: "全部地区", value: "" },
                { label: "CN 国内", value: "cn" },
                { label: "海外", value: "overseas" },
                { label: "未知", value: "unknown" },
              ]}
              onChange={(value) => changeFilter("region", value)}
            />
            <Select
              aria-label="代理能力"
              value={filters.capability}
              options={[
                { label: "全部能力", value: "" },
                { label: "通用 HTTPS", value: "global_ok" },
                { label: "ICP", value: "icp_ok" },
                { label: "天眼查", value: "tyc_ok" },
              ]}
              onChange={(value) => changeFilter("capability", value)}
            />
          </>
        )}
        <Select
          aria-label="代理状态"
          value={filters.status}
          options={[
            { label: "全部状态", value: "" },
            ...[
              origin === "manual" ? "ok" : "active",
              "probing",
              "dead",
              ...(origin === "manual"
                ? ["configured", "cooling", "error"]
                : []),
            ].map((value) => ({
              value,
              label: (
                {
                  active: "健康",
                  ok: "健康",
                  probing: "探测中",
                  dead: "失效",
                  configured: "未检测",
                  cooling: "冷却中",
                  error: "异常",
                } as Record<string, string>
              )[value],
            })),
          ]}
          onChange={(value) => changeFilter("status", value)}
        />
      </div>
      <div className="table-toolbar node-actions">
        <span className="muted">
          共 {number(total)} 个入口 ·{" "}
          {origin === "pool" ? "服务端分页与能力筛选" : "手动入口独立管理"}
        </span>
        <Space>
          <Button
            icon={<ReloadOutlined />}
            onClick={refresh}
            aria-label="刷新列表"
          >
            刷新列表
          </Button>
          {origin === "manual" && (
            <Button
              icon={<ExperimentOutlined />}
              disabled={!!busy || !rows.length}
              loading={busy === "probe"}
              onClick={() =>
                void probe(
                  selected.length
                    ? selected.map(String)
                    : rows.map((row) => row.id),
                )
              }
            >
              {selected.length
                ? `检测所选 ${selected.length} 条`
                : `检测当前页 ${rows.length} 条`}
            </Button>
          )}
          {!!selected.length && (
            <Popconfirm
              title={`删除所选 ${selected.length} 个入口？`}
              onConfirm={() =>
                operate(
                  "delete",
                  () =>
                    origin === "pool"
                      ? deleteProxyPoolNodes(selected.map(String))
                      : deleteManualProxies(selected.map(String)),
                  "所选入口已删除",
                ).then(() => setSelected([]))
              }
            >
              <Button danger disabled={!!busy} icon={<DeleteOutlined />}>
                删除所选
              </Button>
            </Popconfirm>
          )}
          {origin === "pool" && (
            <Popconfirm
              title="清理全部失败节点？"
              description="保留健康入口及共享预算记录。"
              onConfirm={() =>
                operate("cleanup", () => cleanupProxyPool(0), "失败节点已清理")
              }
            >
              <Button disabled={!!busy}>一键清理失败节点</Button>
            </Popconfirm>
          )}
          {origin === "manual" && (
            <Popconfirm
              title="清理全部失败手动入口？"
              onConfirm={() =>
                operate(
                  "cleanup",
                  () => deleteManualProxies(failedManualIds),
                  "失败入口已清理",
                )
              }
            >
              <Button disabled={!!busy || !failedManualIds.length}>
                一键清理失败节点
              </Button>
            </Popconfirm>
          )}
        </Space>
      </div>
      {(origin === "pool" ? pool.error : manual.error) && (
        <LoadError
          message={(origin === "pool" ? pool.error : manual.error)!}
          retry={refresh}
        />
      )}
      <TableFrame
        pagination={{
          current: page,
          pageSize: size,
          total,
          onChange: (next, nextSize) => {
            setPage(size === nextSize ? next : 1);
            setSize(nextSize);
            setSelected([]);
          },
        }}
      >
        <Table<NodeRow>
          rowKey="id"
          columns={columns}
          dataSource={rows}
          loading={origin === "pool" ? pool.loading : manual.loading}
          pagination={false}
          scroll={{ x: origin === "manual" ? 1200 : 1120 }}
          rowSelection={{
            columnWidth: 36,
            selectedRowKeys: selected,
            onChange: setSelected,
          }}
          expandable={{
            columnWidth: 32,
            expandedRowRender: (row) => (
              <div className="node-evidence">
                <span>最近说明：{row.node.last_error || "无异常记录"}</span>
                {row.origin === "pool" ? (
                  <span>
                    来源证据：{row.node.sources?.join(" · ") || row.node.source}
                  </span>
                ) : (
                  <span>
                    用户启用：{row.node.enabled ? "是" : "否"} · 冷却剩余{" "}
                    {row.node.cooldown_seconds ?? 0} 秒
                  </span>
                )}
              </div>
            ),
          }}
        />
      </TableFrame>
      <p className="table-inline-note">
        {origin === "pool"
          ? "新增 / 复查仅处理运维预配置的服务端授权范围。客户端不能提交地址或改变探测目的地；冷却、租约与预算继续生效。"
          : "手动引导入口检测不做出口 IP 回显，ICP 检测使用共享预算；启停意图与检测健康分开。"}
      </p>
      {editing && (
        <ProxyEditor
          node={editing === "new" ? undefined : editing}
          onClose={() => setEditing(undefined)}
          onSaved={refresh}
        />
      )}
      {importing && (
        <ProxyImport onClose={() => setImporting(false)} onSaved={refresh} />
      )}
    </>
  );
}
