import { useMemo, useState } from "react";
import type { Key } from "react";
import {
  Alert,
  App,
  Button,
  Drawer,
  Form,
  Input,
  InputNumber,
  Popconfirm,
  Radio,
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
  ApiError,
  api,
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
  probeProxyPool,
  probeProxyPoolNode,
  testManualProxy,
  toggleManualProxy,
} from "../api";
import { CopyCell, LoadError, Pill, errorText, number } from "./ui";
import { TableFrame } from "./TableFrame";
import { formatDate } from "../formatters";
import { useDebounce, useResource } from "../hooks/useResource";
import type {
  ManualProxy,
  ManualProxyImport,
  ProxyInventoryMode,
  ProxyPoolNode,
} from "../types";

type NodeRow =
  | { origin: "manual"; node: ManualProxy; id: string }
  | { origin: "pool"; node: ProxyPoolNode; id: string };

type ManualProxyRegion = ManualProxy & { region_hint?: string | null };

/** Display names for the raw source ids returned by the backend. */
export const PROXY_SOURCE_LABELS: Record<string, string> = {
  hunter: "Hunter 精准代理",
  maximilianfeix: "全网免费代理聚合",
  manual: "手动入口",
};

export const proxySourceLabel = (id?: string | null) =>
  (id && PROXY_SOURCE_LABELS[id]) || id || "来源未记录";

const regionLabel = (region?: string | null) =>
  region === "cn" ? "中国大陆" : region === "overseas" ? "海外" : "地区未知";

export const manualStatusLabels: Record<string, string> = {
  ok: "健康",
  testing: "检测中",
  configured: "待检测",
  error: "异常",
  dead: "失效",
};

export const manualStatusOptions = [
  { value: "", label: "全部状态" },
  { value: "ok", label: "健康" },
  { value: "testing", label: "检测中" },
  { value: "configured", label: "待检测" },
  { value: "error", label: "异常" },
  { value: "dead", label: "失效" },
  { value: "cooling", label: "冷却中" },
];

/** Manual entries keep cooldown outside the status enum, so filter by predicate. */
export const matchManualStatus = (
  node: Pick<ManualProxy, "status" | "cooldown_seconds">,
  status: string,
) => {
  if (!status) return true;
  if (status === "cooling") return Number(node.cooldown_seconds ?? 0) > 0;
  return node.status === status;
};

export type ProbeOutcome = "ok" | "cooling" | "failed";

/** 429/409 mean "shared budget cooling", never a broken proxy. */
export const classifyProbeStatus = (status?: number): ProbeOutcome =>
  status === 429 || status === 409 ? "cooling" : "failed";

/** Bracket IPv6 literals when composing a proxy URL. */
export const hostForUrl = (host: string) =>
  host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;

export const cooldownSecondsFromMessage = (text: string) => {
  const match = text.match(/(\d+(?:\.\d+)?)\s*(?:秒|s\b)/i);
  return match ? Math.ceil(Number(match[1])) : undefined;
};

type ManualProxyUpdateBody = {
  proxy_url: string;
  enabled: boolean;
  keep_password?: boolean;
  clear_password?: boolean;
};

/** PR #51 returns deferred cooling counts and an operator notice. */
export type ManualProxyImportResult = ManualProxyImport & {
  deferred_cooldown?: number;
  notice?: string;
};

const putManualProxy = (id: string, body: ManualProxyUpdateBody) =>
  api<ManualProxy>(`/api/v1/settings/manual-proxies/${id}`, {
    method: "PUT",
    body: JSON.stringify(body),
  });

export type ManualProxyEditDraft = {
  scheme: string;
  host: string;
  port: number;
  username: string;
  password: string;
  enabled: boolean;
  mode: "keep" | "replace";
};

export type ManualProxyEditPlan =
  | { action: "toggle"; body?: undefined; clearsPassword: false }
  | {
      action: "update";
      body: ManualProxyUpdateBody;
      clearsPassword: boolean;
    };

/**
 * Build the PUT body without ever silently dropping a saved password.
 * `keep_password` tells the server to keep the stored credential; when only
 * the enable switch changed we use the dedicated toggle endpoint instead.
 */
export const planManualProxyEdit = (
  node: Pick<
    ManualProxy,
    "scheme" | "host" | "port" | "username" | "has_password" | "enabled"
  >,
  draft: ManualProxyEditDraft,
): ManualProxyEditPlan => {
  const keepCredentials = draft.mode === "keep" && node.has_password;
  const addressChanged =
    draft.scheme !== node.scheme ||
    draft.host.trim() !== node.host ||
    Number(draft.port) !== node.port ||
    (keepCredentials ? false : draft.username.trim() !== (node.username ?? ""));
  if (keepCredentials && !addressChanged && draft.enabled !== node.enabled)
    return { action: "toggle", clearsPassword: false };
  const auth = draft.username.trim()
    ? keepCredentials
      ? `${encodeURIComponent(draft.username.trim())}@`
      : `${encodeURIComponent(draft.username.trim())}${
          draft.password ? `:${encodeURIComponent(draft.password)}` : ""
        }@`
    : "";
  const proxyUrl = `${draft.scheme}://${auth}${hostForUrl(draft.host.trim())}:${Number(draft.port)}`;
  if (keepCredentials)
    return {
      action: "update",
      body: { proxy_url: proxyUrl, enabled: draft.enabled, keep_password: true },
      clearsPassword: false,
    };
  const clearsPassword = Boolean(node.has_password && !draft.password);
  return {
    action: "update",
    body: clearsPassword
      ? { proxy_url: proxyUrl, enabled: draft.enabled, clear_password: true }
      : { proxy_url: proxyUrl, enabled: draft.enabled },
    clearsPassword,
  };
};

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

const sourceIdsOf = (node: ProxyPoolNode) =>
  (node.sources?.length ? node.sources : [node.source])
    .map((id) => proxySourceLabel(id))
    .join(" · ");

function ProxyEditor({
  node,
  onClose,
  onSaved,
}: {
  node?: ManualProxy;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { message, modal } = App.useApp();
  const [form] = Form.useForm();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [mode, setMode] = useState<"keep" | "replace">(
    node?.has_password ? "keep" : "replace",
  );
  const submit = async (values: {
    proxy_url?: string;
    scheme?: string;
    host?: string;
    port?: number;
    username?: string;
    password?: string;
    enabled: boolean;
  }) => {
    setError(undefined);
    if (!node) {
      setBusy(true);
      try {
        await createManualProxy(values.proxy_url!.trim(), values.enabled);
        message.success("入口已添加，检测通过后可用于查询");
        onSaved();
        onClose();
      } catch (error) {
        setError(errorText(error));
      } finally {
        setBusy(false);
      }
      return;
    }
    const plan = planManualProxyEdit(node, {
      scheme: values.scheme!,
      host: values.host!,
      port: Number(values.port),
      username: values.username ?? "",
      password: values.password ?? "",
      enabled: values.enabled,
      mode,
    });
    if (plan.action === "update" && plan.clearsPassword) {
      const confirmed = await new Promise<boolean>((resolve) => {
        modal.confirm({
          title: "清空已保存的密码？",
          content:
            "密码留空会清除该入口的认证信息，依赖此凭证的查询将立即失败。确认继续？",
          okText: "清空并保存",
          okButtonProps: { danger: true },
          cancelText: "返回修改",
          onOk: () => resolve(true),
          onCancel: () => resolve(false),
        });
      });
      if (!confirmed) return;
    }
    setBusy(true);
    try {
      if (plan.action === "toggle") {
        await toggleManualProxy(node.id);
        message.success("启用意图已更新，已保存密码保持不变");
      } else {
        await putManualProxy(node.id, plan.body);
        message.success(
          plan.body.keep_password
            ? "入口已更新，已保留原密码；请重新检测"
            : "入口已更新并替换凭证；请重新检测",
        );
      }
      onSaved();
      onClose();
    } catch (error) {
      if (
        plan.action === "update" &&
        plan.body.keep_password &&
        error instanceof ApiError &&
        (error.status === 422 || error.status === 400)
      ) {
        setError(
          `当前服务端暂不支持“保留原密码”的地址变更（${error.status}），本次未做任何修改。请切换到“修改或清空密码”重新输入，或只调整启用状态。`,
        );
      } else setError(errorText(error));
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
        <h2>{node ? "修改地址或凭证" : "连接一个可用出口"}</h2>
        <p>
          {node
            ? "只改端口或启用状态时不会覆盖已保存密码；密码永不回显。"
            : "手动入口与持久池分别管理，查询时合并准入。"}
        </p>
      </div>
      {node && (
        <div className="configuration-budget">
          <strong className="mono">
            {node.scheme}://{hostForUrl(node.host)}:{node.port}
          </strong>
          <p>
            认证状态：{" "}
            {node.has_password ? (
              <Pill tone="success">已保存密码</Pill>
            ) : (
              <Pill>无认证</Pill>
            )}
            {node.username && (
              <span className="muted"> · 用户名 {node.username}</span>
            )}
          </p>
        </div>
      )}
      <Form
        layout="vertical"
        form={form}
        onFinish={submit}
        initialValues={
          node
            ? {
                scheme: node.scheme,
                host: node.host,
                port: node.port,
                username: node.username ?? "",
                password: "",
                enabled: node.enabled,
              }
            : { proxy_url: "", enabled: true }
        }
        requiredMark={false}
      >
        {node ? (
          <>
            <div
              style={{ display: "flex", gap: 10, alignItems: "flex-start" }}
            >
              <Form.Item
                name="scheme"
                label="协议"
                style={{ width: 110 }}
                rules={[{ required: true }]}
              >
                <Select
                  options={["http", "https", "socks5", "socks5h"].map(
                    (value) => ({ value, label: value.toUpperCase() }),
                  )}
                />
              </Form.Item>
              <Form.Item
                name="host"
                label="主机"
                style={{ flex: 1 }}
                rules={[
                  { required: true, message: "请输入主机" },
                  {
                    pattern: /^[^\s/@]+$/,
                    message: "主机不能包含协议或凭证",
                  },
                ]}
              >
                <Input placeholder="proxy.example.com" />
              </Form.Item>
              <Form.Item
                name="port"
                label="端口"
                style={{ width: 100 }}
                rules={[{ required: true, message: "请输入端口" }]}
              >
                <InputNumber min={1} max={65535} precision={0} />
              </Form.Item>
            </div>
            {node.has_password ? (
              <Form.Item label="密码处理">
                <Radio.Group
                  value={mode}
                  onChange={(event) => setMode(event.target.value)}
                  options={[
                    {
                      value: "keep",
                      label: "保持已保存密码",
                    },
                    {
                      value: "replace",
                      label: "修改或清空密码",
                    },
                  ]}
                />
                <p className="field-help" style={{ marginTop: 6 }}>
                  {mode === "keep"
                    ? "只提交地址与启用状态，凭证保持原值。"
                    : "需要重新输入密码；留空表示清空已保存密码（会二次确认）。"}
                </p>
              </Form.Item>
            ) : null}
            <div
              style={{ display: "flex", gap: 10, alignItems: "flex-start" }}
            >
              <Form.Item
                name="username"
                label="用户名"
                style={{ flex: 1 }}
                extra={
                  mode === "keep" && node.has_password
                    ? "保持密码时用户名与已保存凭证一起保留"
                    : "无认证可留空"
                }
              >
                <Input
                  autoComplete="off"
                  disabled={mode === "keep" && node.has_password}
                  placeholder="username"
                />
              </Form.Item>
              <Form.Item
                name="password"
                label="密码"
                style={{ flex: 1 }}
                extra={
                  mode === "keep" && node.has_password
                    ? "已保存密码保持不变"
                    : "留空表示清空或使用无认证入口"
                }
              >
                <Input.Password
                  autoComplete="new-password"
                  disabled={mode === "keep" && node.has_password}
                  placeholder={
                    mode === "keep" && node.has_password
                      ? "保持已保存密码"
                      : "输入新密码"
                  }
                />
              </Form.Item>
            </div>
          </>
        ) : (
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
        )}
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

export type ImportSummary = {
  addedThrough: number | null;
  coolingKept: number | null;
  skipped: number;
};

/** Split an import response into the three user-facing buckets. */
export const summarizeProxyImport = (
  result: {
    added: number;
    duplicates: number;
    invalid: number;
    failed?: number;
    deferred_cooldown?: number;
  },
  probed: boolean,
): ImportSummary => {
  const deferred = Math.max(0, result.deferred_cooldown ?? 0);
  // A server-side deferral proves the import was probed even if the local
  // switch was off, so surface it instead of hiding the returned count.
  const probedByServer = probed || deferred > 0;
  return {
    addedThrough: probedByServer
      ? Math.max(0, result.added - deferred)
      : null,
    coolingKept: probedByServer ? deferred : null,
    skipped: result.duplicates + result.invalid + (result.failed ?? 0),
  };
};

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
  const [summary, setSummary] = useState<ImportSummary>();
  const [notice, setNotice] = useState<string>();
  const [onlyHealthy, setOnlyHealthy] = useState(false);
  const preview = useMemo(() => parseProxyImport(content), [content]);
  const submit = async () => {
    setBusy(true);
    setFeedback(undefined);
    setSummary(undefined);
    setNotice(undefined);
    try {
      const result = (await importManualProxies(
        content,
        onlyHealthy,
      )) as ManualProxyImportResult;
      const counts = summarizeProxyImport(result, onlyHealthy);
      const deferred = Math.max(0, result.deferred_cooldown ?? 0);
      setSummary(counts);
      setNotice(result.notice || undefined);
      setFeedback(
        `已添加 ${result.added}${deferred ? `（其中冷却待复检 ${deferred}）` : ""}，已存在 ${result.duplicates}，无效 ${result.invalid}${
          onlyHealthy ? `，测活未通过 ${result.failed ?? 0}` : ""
        }。${result.errors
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
        <p>每批最多 1,000 条；重复入口不会覆盖已有凭证。</p>
      </div>
      <label className="file-import">
        <ImportOutlined /> 选择 TXT / JSON 文件
        <input
          type="file"
          accept=".txt,.json"
          aria-label="选择代理导入文件"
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
        rows={10}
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
      {summary && (
        <div className="import-preview" role="status">
          <Pill tone={summary.addedThrough ? "success" : "neutral"}>
            新增通过 {summary.addedThrough ?? "—"}
          </Pill>
          <Pill tone={summary.coolingKept ? "warning" : "neutral"}>
            冷却待复检 {summary.coolingKept ?? "—"}
          </Pill>
          <Pill tone={summary.skipped ? "warning" : "neutral"}>
            失败跳过 {summary.skipped}
          </Pill>
        </div>
      )}
      {notice && (
        <Alert
          type="warning"
          showIcon
          title="部分新代理待复检"
          description={notice}
        />
      )}
      {feedback && (
        <div className="configuration-budget" role="status">
          {feedback}
        </div>
      )}
      <Space align="start">
        <Switch
          checked={onlyHealthy}
          onChange={setOnlyHealthy}
          aria-label="导入后测活并仅保留测通节点"
        />
        <div>
          <span>导入后测活（仅保留测通节点）</span>
          <small className="block muted">
            开启后按共享预算测活：仅删除真实连接/认证失败；429/409
            冷却保留待复检。
          </small>
        </div>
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

type ProbeReport = {
  scope: string;
  ok: number;
  cooling: number;
  failed: number;
  message: string;
  limited?: boolean;
};

export function ProxyNodes({
  onHealthChange,
  onInventory,
  refreshKey,
  inventoryEnabled,
  poolTotal,
  manualTotal,
}: {
  onHealthChange: () => void;
  onInventory: (mode: ProxyInventoryMode) => void;
  refreshKey: number;
  inventoryEnabled: boolean;
  poolTotal?: number;
  manualTotal?: number;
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
  const [probeReport, setProbeReport] = useState<ProbeReport>();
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
        matchManualStatus(node, filters.status) &&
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
    if (!ids.length) return;
    setBusy("probe");
    setProbeReport(undefined);
    if (origin === "pool") {
      try {
        const result = await probeProxyPool(ids);
        setProbeReport({
          scope: ids.length === rows.length ? "检测当前页" : "检测所选",
          ok: result.ok,
          cooling: result.skipped,
          failed: result.failed,
          message: result.message || "检测完成",
          limited: result.limited,
        });
        if (result.limited)
          message.warning(
            `共享冷却已触发：通过 ${result.ok} · 冷却跳过 ${result.skipped} · 失败 ${result.failed}`,
          );
        else if (result.failed)
          message.warning(
            `检测完成：通过 ${result.ok} · 冷却跳过 ${result.skipped} · 失败 ${result.failed}`,
          );
        else
          message.success(
            `检测完成：通过 ${result.ok} · 冷却跳过 ${result.skipped}`,
          );
        refresh();
      } catch (error) {
        if (error instanceof ApiError && error.status === 429) {
          setProbeReport({
            scope: "检测所选",
            ok: 0,
            cooling: ids.length,
            failed: 0,
            message: errorText(error),
            limited: true,
          });
          message.warning(`共享冷却中，未消耗检测：${errorText(error)}`);
        } else message.error(errorText(error));
      } finally {
        setBusy(undefined);
      }
      return;
    }
    let ok = 0;
    let cooling = 0;
    let failed = 0;
    const details: string[] = [];
    for (const id of ids) {
      try {
        await testManualProxy(id);
        ok++;
      } catch (error) {
        const status = error instanceof ApiError ? error.status : undefined;
        const matched = classifyProbeStatus(status);
        if (matched === "cooling") {
          cooling++;
          const seconds =
            cooldownSecondsFromMessage(errorText(error)) ?? undefined;
          details.push(
            `冷却跳过（${status}）${seconds ? ` · 约 ${seconds} 秒后可复检` : ""}`,
          );
        } else {
          failed++;
          details.push(errorText(error));
        }
      }
    }
    setProbeReport({
      scope:
        selected.length && ids.length === selected.length
          ? "检测所选"
          : "检测当前页",
      ok,
      cooling,
      failed,
      message: details.slice(0, 3).join("；") || "全部通过",
    });
    if (cooling)
      message.warning(
        `检测 ${ids.length} 条：通过 ${ok}，冷却跳过 ${cooling}，失败 ${failed}`,
      );
    else if (failed)
      message.warning(`检测 ${ids.length} 条：通过 ${ok}，失败 ${failed}`);
    else message.success(`检测 ${ids.length} 条：全部通过`);
    refresh();
    setBusy(undefined);
  };
  const probeSingle = async (row: NodeRow) => {
    const key = `probe:${row.id}`;
    setBusy(key);
    setProbeReport(undefined);
    try {
      if (row.origin === "pool") {
        const result = await probeProxyPoolNode(row.id);
        setProbeReport({
          scope: "单节点检测",
          ok: 1,
          cooling: 0,
          failed: 0,
          message: `通过 · ${result.latency_ms} ms · ${result.target}`,
        });
        message.success("代理检测通过");
      } else {
        const result = await testManualProxy(row.id);
        setProbeReport({
          scope: "单节点检测",
          ok: 1,
          cooling: 0,
          failed: 0,
          message: `通过 · ${result.latency_ms} ms · ${result.target}`,
        });
        message.success("入口检测通过");
      }
      refresh();
    } catch (error) {
      const status = error instanceof ApiError ? error.status : undefined;
      const outcome = classifyProbeStatus(status);
      if (outcome === "cooling") {
        const seconds =
          cooldownSecondsFromMessage(errorText(error)) ?? undefined;
        setProbeReport({
          scope: "单节点检测",
          ok: 0,
          cooling: 1,
          failed: 0,
          message: `${errorText(error)}${seconds ? ` · 约 ${seconds} 秒后可复检` : ""}`,
          limited: status === 429,
        });
        message.warning(`冷却跳过，未计为失败：${errorText(error)}`);
      } else {
        setProbeReport({
          scope: "单节点检测",
          ok: 0,
          cooling: 0,
          failed: 1,
          message: errorText(error),
        });
        message.error(`检测失败：${errorText(error)}`);
      }
      refresh();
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
      width: 160,
      render: (_, row) => (
        <div style={{ minWidth: 0 }}>
          <CopyCell
            displayValue={
              row.origin === "pool"
                ? row.node.url.replace(/^[a-z0-9]+:\/\//i, "")
                : `${hostForUrl(row.node.host)}:${row.node.port}`
            }
            value={
              row.origin === "pool"
                ? row.node.url
                : `${row.node.scheme}://${hostForUrl(row.node.host)}:${row.node.port}`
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
      title: "协议 / 地区",
      width: 96,
      render: (_, row) => (
        <div>
          <span className="soft-label mono">{row.node.scheme.toUpperCase()}</span>
          <small className="block muted" style={{ marginTop: 2 }}>
            {row.origin === "pool"
              ? regionLabel(row.node.region)
              : regionLabel((row.node as ManualProxyRegion).region_hint)}
          </small>
        </div>
      ),
    },
    {
      title: "来源",
      width: origin === "pool" ? 98 : 96,
      render: (_, row) =>
        row.origin === "pool" ? (
          <Tooltip title={sourceIdsOf(row.node)}>
            <span className="secondary truncate">
              {proxySourceLabel(row.node.source)}
            </span>
          </Tooltip>
        ) : (
          <span className="secondary truncate">手动配置入口</span>
        ),
    },
    {
      title: "能力",
      width: origin === "pool" ? 140 : 104,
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
      width: 96,
      render: (_, row) => {
        const cooldown = Number(
          row.origin === "manual" ? (row.node.cooldown_seconds ?? 0) : 0,
        );
        const cooling =
          cooldown > 0 ||
          ["cooling", "cooldown"].includes(row.node.status);
        const label =
          row.origin === "manual"
            ? (manualStatusLabels[row.node.status] ?? row.node.status)
            : ({
                active: "健康",
                healthy: "健康",
                ok: "健康",
                probing: "探测中",
                dead: "失效",
                configured: "未检测",
                cooling: "冷却中",
                cooldown: "冷却中",
                error: "异常",
                testing: "检测中",
              }[row.node.status] ?? row.node.status);
        return (
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "flex-start",
              gap: 3,
            }}
          >
            {cooling && (
              <Tooltip title="共享冷却中，冷却结束前不会派发">
                <span>
                  <Pill tone="warning">
                    冷却 {cooldown > 0 ? `${Math.ceil(cooldown)}s` : "中"}
                  </Pill>
                </span>
              </Tooltip>
            )}
            <Pill
              tone={
                ["active", "healthy", "ok"].includes(row.node.status)
                  ? "success"
                  : row.node.status === "dead"
                    ? "danger"
                    : row.node.status === "error"
                      ? "danger"
                      : row.node.status === "testing" ||
                          row.node.status === "probing"
                        ? "info"
                        : "neutral"
              }
              pulse={
                row.node.status === "probing" || row.node.status === "testing"
              }
            >
              {label}
            </Pill>
          </div>
        );
      },
    },
    {
      title: "延迟",
      width: 64,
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
      width: 44,
      align: "right",
      render: (_, row) => (
        <span className="numeric">
          {row.origin === "pool" ? row.node.fail_count : row.node.failure_count}
        </span>
      ),
    },
    {
      title: "最近检测",
      width: 92,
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
      width: origin === "manual" ? 150 : 96,
      fixed: "right",
      render: (_, row) => (
        <Space size={2}>
          {row.origin === "manual" && (
            <Tooltip title={row.node.enabled ? "停用此入口" : "启用此入口"}>
              <Switch
                size="small"
                checked={row.node.enabled}
                aria-label={`${row.node.enabled ? "停用" : "启用"}入口 ${row.node.host}`}
                disabled={!!busy}
                onChange={() =>
                  void operate(
                    row.id,
                    () => toggleManualProxy(row.id),
                    "启用意图已更新",
                  )
                }
              />
            </Tooltip>
          )}
          {row.origin === "manual" && (
            <Button
              type="text"
              size="small"
              icon={<EditOutlined />}
              aria-label={`编辑入口 ${row.node.host}`}
              onClick={() => setEditing(row.node)}
            />
          )}
          <Button
            type="text"
            size="small"
            loading={busy === `probe:${row.id}`}
            disabled={!!busy}
            aria-label={`检测 ${row.origin === "pool" ? row.node.url : row.node.host}`}
            onClick={() => void probeSingle(row)}
          >
            检测
          </Button>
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
            {
              label: `持久代理池 (${number(poolTotal ?? pool.data?.total ?? 0)})`,
              value: "pool",
            },
            {
              label: `手动入口 (${number(manualTotal ?? (manual.data?.manual_proxies ?? []).length)})`,
              value: "manual",
            },
          ]}
          onChange={(value) => {
            setOrigin(value as typeof origin);
            setPage(1);
            setSelected([]);
            setProbeReport(undefined);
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
            inventoryEnabled && (
              <>
                <Button
                  aria-label="复查服务端清单已有节点"
                  icon={<ExperimentOutlined />}
                  onClick={() => onInventory("recheck")}
                >
                  复查服务端清单已有节点
                </Button>
                <Button
                  aria-label="新增服务端清单节点"
                  type="primary"
                  icon={<PlusOutlined />}
                  onClick={() => onInventory("add")}
                >
                  新增服务端清单节点
                </Button>
              </>
            )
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
              { label: PROXY_SOURCE_LABELS.hunter, value: "hunter" },
              { label: PROXY_SOURCE_LABELS.manual, value: "manual" },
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
          options={
            origin === "manual"
              ? manualStatusOptions
              : [
                  { label: "全部状态", value: "" },
                  { label: "健康", value: "active" },
                  { label: "探测中", value: "probing" },
                  { label: "失效", value: "dead" },
                ]
          }
          onChange={(value) => changeFilter("status", value)}
        />
      </div>
      <div className="table-toolbar node-actions">
        <span className="muted">{number(total)} 个入口</span>
        <Space>
          <Button
            icon={<ReloadOutlined />}
            onClick={refresh}
            aria-label="刷新列表"
          >
            刷新列表
          </Button>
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
              description={`将清理 ${number(pool.data?.counts?.dead ?? 0)} 个失效节点，保留健康入口及共享预算记录。`}
              onConfirm={() =>
                operate("cleanup", () => cleanupProxyPool(0), "失败节点已清理")
              }
            >
              <Button
                disabled={!!busy || !(pool.data?.counts?.dead ?? 0)}
                aria-label="一键清理失败节点"
              >
                一键清理失败节点
              </Button>
            </Popconfirm>
          )}
          {origin === "manual" && (
            <Popconfirm
              title={`清理 ${failedManualIds.length} 个失败手动入口？`}
              description="仅清理状态为失效或异常的入口，启用意图不受影响。"
              onConfirm={() =>
                operate(
                  "cleanup",
                  () => deleteManualProxies(failedManualIds),
                  "失败入口已清理",
                )
              }
            >
              <Button
                disabled={!!busy || !failedManualIds.length}
                aria-label="一键清理失败节点"
              >
                一键清理失败节点
              </Button>
            </Popconfirm>
          )}
        </Space>
      </div>
      {probeReport && (
        <Alert
          style={{ margin: "0 20px 12px" }}
          type={
            probeReport.failed
              ? "warning"
              : probeReport.cooling
                ? "warning"
                : "success"
          }
          showIcon
          closable
          onClose={() => setProbeReport(undefined)}
          title={`${probeReport.scope}：通过 ${probeReport.ok} · 冷却跳过 ${probeReport.cooling} · 失败 ${probeReport.failed}`}
          description={
            probeReport.message +
            (probeReport.cooling
              ? "（冷却跳过不计入失败，恢复后可在池内复检）"
              : "")
          }
        />
      )}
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
          tableLayout="fixed"
          scroll={{ x: origin === "manual" ? 970 : 954 }}
          rowSelection={{
            columnWidth: 36,
            selectedRowKeys: selected,
            onChange: setSelected,
          }}
          expandable={{
            columnWidth: 32,
            expandedRowRender: (row) => (
              <div className="node-evidence">
                <span>
                  失败原因：{row.node.last_error || "无异常记录"}
                  {row.origin === "pool"
                    ? ` · 失败 ${row.node.fail_count} 次 · 成功 ${row.node.success_count} 次`
                    : ` · 失败 ${row.node.failure_count} 次`}
                </span>
                {row.origin === "pool" ? (
                  <>
                    <span>
                      来源证据：{sourceIdsOf(row.node)} · 地区：
                      {regionLabel(row.node.region)}
                    </span>
                    <span>
                      最近成功：{formatDate(row.node.last_ok_at)} · 阶段检测：TCP{" "}
                      {row.node.stage1_ok == null
                        ? "—"
                        : row.node.stage1_ok
                          ? "通过"
                          : "未通过"}{" "}
                      · TLS{" "}
                      {row.node.tls_ok == null
                        ? "—"
                        : row.node.tls_ok
                          ? "通过"
                          : "未通过"}
                    </span>
                  </>
                ) : (
                  <>
                    <span>
                      用户启用：{row.node.enabled ? "是" : "否"} · 冷却剩余{" "}
                      {number(row.node.cooldown_seconds)} 秒 · 地区提示：
                      {regionLabel((row.node as ManualProxyRegion).region_hint)}
                    </span>
                    <span>
                      出口 IP：{row.node.egress_ip || "未回显（ICP 不探测出口 IP）"}{" "}
                      · 最近成功：
                      {["ok", "ready"].includes(row.node.status)
                        ? formatDate(row.node.last_tested_at)
                        : "—"}
                    </span>
                  </>
                )}
              </div>
            ),
          }}
        />
      </TableFrame>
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
