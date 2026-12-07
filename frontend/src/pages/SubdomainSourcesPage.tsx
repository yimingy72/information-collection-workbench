import { useMemo, useState } from "react";
import {
  Alert,
  App,
  Button,
  Drawer,
  Form,
  Input,
  Popconfirm,
  Popover,
  Segmented,
  Select,
  Skeleton,
  Space,
  Switch,
} from "antd";
import {
  ApiOutlined,
  CheckCircleOutlined,
  ExportOutlined,
  ExperimentOutlined,
  LockOutlined,
  ReloadOutlined,
  SearchOutlined,
} from "@ant-design/icons";
import {
  ApiError,
  clearSourceCredentials,
  getSourceCatalog,
  saveSource,
  testSource,
  testSourceBatch,
} from "../api";
import {
  LoadError,
  PageHeading,
  Pill,
  errorText,
  number,
} from "../components/ui";
import { formatDate } from "../formatters";
import { useResource } from "../hooks/useResource";
import type { SourceTest, SubdomainSource } from "../types";

const proxyLabels: Record<string, string> = {
  pool: "全局池",
  cn_pool: "国内池",
  overseas_pool: "境外池",
  direct: "直连（禁止）",
};
const testLabels: Record<string, string> = {
  ok: "通过",
  failed: "未通过",
  error: "未通过",
  skipped: "跳过",
  unverified: "未验证",
  unsupported: "不支持",
  unknown: "未知",
};
const retired = (source: SubdomainSource) =>
  source.category === "retired" || source.availability !== "supported";
const httpSource = (source: SubdomainSource) =>
  source.network_transport !== "system_dns";

function TestResult({ result }: { result: SourceTest }) {
  const checks = [
    ["connectivity", "网络连通"],
    ["credentials", "凭证校验"],
    ["capability", "配额 / 能力"],
  ];
  return (
    <div className="test-result">
      <div className="test-result-checks">
        {checks.map(([key, label]) => (
          <Pill
            key={key}
            tone={
              result.checks?.[key] === "ok"
                ? "success"
                : ["failed", "error"].includes(result.checks?.[key])
                  ? "warning"
                  : "neutral"
            }
          >
            {label} · {testLabels[result.checks?.[key]] ?? "未验证"}
          </Pill>
        ))}
      </div>
      <p className="numeric">
        延迟 {number(result.latency_ms)} ms{" "}
        <span className="muted">· {formatDate(result.checked_at)}</span>
      </p>
      {result.quota?.remaining != null && (
        <p>
          剩余额度：<b className="numeric">{number(result.quota.remaining)}</b>{" "}
          {result.quota.unit}
        </p>
      )}
      {result.quota?.note && <p className="muted">{result.quota.note}</p>}
      {result.hint && <p className="muted">{result.hint}</p>}
      {result.error && (
        <p className="field-error">
          {typeof result.error === "string"
            ? result.error
            : result.error.message}
        </p>
      )}
      <small className="muted">
        检测不消耗主动查询配额；未验证不代表能力可用。
      </small>
    </div>
  );
}

function SourceConfiguration({
  source,
  available,
  onUpdate,
  onClose,
}: {
  source: SubdomainSource;
  available: number;
  onUpdate: (source: SubdomainSource) => void;
  onClose: () => void;
}) {
  const { message, modal } = App.useApp();
  const [current, setCurrent] = useState(source);
  const [form] = Form.useForm();
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<SourceTest>();
  const credentials = () =>
    Object.fromEntries(
      current.credential_fields.flatMap((field) => {
        const value = form.getFieldValue(field.name);
        if (typeof value !== "string") return [];
        if (field.secret)
          return value.trim() ? [[field.name, value.trim()]] : [];
        return value.trim() !== (current.public_values[field.name] ?? "")
          ? [[field.name, value.trim()]]
          : [];
      }),
    );
  const close = () => {
    if (!dirty) {
      onClose();
      return;
    }
    modal.confirm({
      title: "放弃未保存的配置？",
      content: "本次新输入的密钥只保留在当前编辑期间。",
      okText: "放弃修改",
      cancelText: "继续编辑",
      onOk: onClose,
    });
  };
  const update = (next: SubdomainSource) => {
    setCurrent(next);
    onUpdate(next);
  };
  const handleError = async (error: unknown) => {
    if (error instanceof ApiError && error.status === 412) {
      try {
        const fresh = await getSourceCatalog();
        const next = fresh.items.find((item) => item.id === current.id);
        if (next) update(next);
        setError(
          "配置已被其他会话修改，已刷新最新版本。你的输入仍保留，请核对后重新保存。",
        );
      } catch {
        setError("版本冲突，刷新最新配置失败。请保留草稿后重试。");
      }
    } else setError(errorText(error));
  };
  const save = async () => {
    try {
      await form.validateFields();
    } catch {
      return;
    }
    setBusy("save");
    setError(undefined);
    try {
      const next = await saveSource(current, {
        enabled: form.getFieldValue("enabled"),
        ...(httpSource(current)
          ? { proxy_mode: form.getFieldValue("proxy_mode") }
          : {}),
        credentials: credentials(),
      });
      update(next);
      current.credential_fields
        .filter((field) => field.secret)
        .forEach((field) => form.setFieldValue(field.name, undefined));
      setDirty(false);
      message.success("配置已安全保存");
    } catch (error) {
      await handleError(error);
    } finally {
      setBusy(undefined);
    }
  };
  const test = async () => {
    try {
      await form.validateFields();
    } catch {
      return;
    }
    setBusy("test");
    setError(undefined);
    try {
      const fields = credentials();
      const response = await testSource(current.id, {
        mode: current.auth_mode === "required" ? "credentials" : "connectivity",
        ...(Object.keys(fields).length ? { credentials: fields } : {}),
        ...(httpSource(current)
          ? { proxy_mode: form.getFieldValue("proxy_mode") }
          : {}),
      });
      setResult(response);
    } catch (error) {
      await handleError(error);
    } finally {
      setBusy(undefined);
    }
  };
  const clear = async () => {
    setBusy("clear");
    setError(undefined);
    try {
      const response = await clearSourceCredentials(current);
      update(response.source);
      current.credential_fields
        .filter((field) => field.secret)
        .forEach((field) => form.setFieldValue(field.name, undefined));
      setDirty(false);
      message.success("已清空保存的密钥");
    } catch (error) {
      await handleError(error);
    } finally {
      setBusy(undefined);
    }
  };
  const noProxy = httpSource(current) && available === 0;
  return (
    <Drawer
      title={
        <Space>
          <span className="source-avatar">
            <ApiOutlined />
          </span>
          <span>{current.name} 配置</span>
          {dirty && <Pill tone="warning">未保存</Pill>}
        </Space>
      }
      size={560}
      open
      onClose={close}
      className="source-drawer"
      styles={{ body: { padding: 24 } }}
    >
      <div className="drawer-intro">
        <span className="eyebrow">SOURCE INTEGRATION</span>
        <h2>连接 {current.name}</h2>
        <p>{current.description}</p>
      </div>
      <div className="source-application">
        <div>
          <Pill tone={current.configured ? "success" : "neutral"}>
            {current.auth_mode !== "required"
              ? "免密源"
              : current.configured
                ? "已配密钥"
                : "待配置 Key"}
          </Pill>
          <span className="muted">版本 {current.revision}</span>
        </div>
        {(current.key_url || current.homepage) && (
          <a
            href={current.key_url || current.homepage}
            target="_blank"
            rel="noreferrer"
          >
            {current.auth_mode === "required"
              ? "前往官网申请 Key"
              : "查看数据源官网"}{" "}
            <ExportOutlined />
          </a>
        )}
      </div>
      {current.quota_note && <p className="quota-note">{current.quota_note}</p>}
      {current.id === "hunter" && (
        <Alert
          type="info"
          showIcon
          title="与代理池共用同一 Hunter API Key"
          description="保存或清空会同时影响子域名采集与 Hunter 代理拉取。Hunter 固定使用国内代理池。"
        />
      )}
      <Form
        form={form}
        layout="vertical"
        requiredMark={false}
        initialValues={{
          ...current.public_values,
          enabled: current.enabled,
          proxy_mode:
            current.proxy_mode === "direct" ? "pool" : current.proxy_mode,
        }}
        onValuesChange={() => setDirty(true)}
        className="source-config-form"
      >
        <Form.Item name="enabled" label="参与后续扫描" valuePropName="checked">
          <Switch checkedChildren="已启用" unCheckedChildren="已停用" />
        </Form.Item>
        {current.credential_fields.map((field) => (
          <Form.Item
            key={field.name}
            name={field.name}
            label={
              <span>
                {field.label}{" "}
                {field.secret && <LockOutlined className="muted" />}
              </span>
            }
            extra={
              field.secret
                ? "已保存的密钥不会回显；显隐按钮仅作用于本次新输入。"
                : field.help
            }
            rules={[
              {
                required:
                  field.required &&
                  !current.credential_status?.[field.name]?.configured,
                whitespace: true,
                message: `请输入${field.label}`,
              },
              ...(field.input_type === "email"
                ? [{ type: "email" as const, message: "请输入有效邮箱地址" }]
                : []),
            ]}
          >
            {field.secret ? (
              <Input.Password
                autoComplete="new-password"
                placeholder={
                  current.credential_status?.[field.name]?.configured
                    ? "已安全加密存储 · 留空保持不变"
                    : `输入${field.label}`
                }
              />
            ) : (
              <Input
                type={field.input_type === "email" ? "email" : "text"}
                autoComplete="off"
                placeholder={field.help}
              />
            )}
          </Form.Item>
        ))}
        {httpSource(current) ? (
          <Form.Item
            name="proxy_mode"
            label="HTTP 代理策略"
            extra={
              current.id === "hunter"
                ? "Hunter 仅通过已检测成功的国内代理入口访问。"
                : "所有业务 HTTP 必须使用代理池；失败时仅在池内恢复。"
            }
            rules={[
              { required: true, message: "请选择代理池" },
              {
                validator: (_, value) =>
                  value === "direct"
                    ? Promise.reject(new Error("业务 HTTP 禁止直连"))
                    : Promise.resolve(),
              },
            ]}
          >
            <Select
              disabled={current.id === "hunter"}
              options={(current.allowed_proxy_modes.length
                ? current.allowed_proxy_modes
                : ["pool"]
              ).map((value) => ({
                value,
                label: proxyLabels[value] ?? value,
                disabled: value === "direct",
              }))}
            />
          </Form.Item>
        ) : (
          <div className="system-dns-note">
            <Pill>系统 DNS</Pill>
            <p>使用系统解析器，不经过 HTTP 代理。</p>
          </div>
        )}
      </Form>
      <div className="configuration-budget">
        <strong>系统限额保护</strong>
        <p>检测与业务请求共享代理预算和冷却。保存配置不会重置限额。</p>
      </div>
      {noProxy && (
        <Alert
          type="warning"
          showIcon
          title="暂无可用代理，请先在代理池添加并检测"
        />
      )}
      {(result || current.last_test) && (
        <div className="configuration-test">
          <h3>最近检测结果</h3>
          <TestResult result={result ?? current.last_test!} />
        </div>
      )}
      {error && <Alert type="warning" showIcon title={error} />}
      <div className="drawer-sticky-actions source-drawer-actions">
        <Popconfirm
          title="清空此源的保存密钥？"
          description={
            current.id === "hunter"
              ? "同时影响 Hunter 子域名与代理拉取。"
              : "不会清除非密字段和启用意图。"
          }
          onConfirm={clear}
        >
          <Button
            danger
            type="text"
            disabled={
              !current.configured ||
              !!busy ||
              !current.credential_fields.some((field) => field.secret)
            }
            loading={busy === "clear"}
          >
            清空密钥
          </Button>
        </Popconfirm>
        <Space>
          <Button
            disabled={!!busy || noProxy}
            loading={busy === "test"}
            onClick={() => void test()}
          >
            测试当前配置
          </Button>
          <Button
            type="primary"
            disabled={!!busy}
            loading={busy === "save"}
            onClick={() => void save()}
          >
            保存配置
          </Button>
        </Space>
      </div>
    </Drawer>
  );
}

export default function SubdomainSourcesPage() {
  const { message } = App.useApp();
  const resource = useResource(getSourceCatalog);
  const [category, setCategory] = useState("all");
  const [keyword, setKeyword] = useState("");
  const [configuredOnly, setConfiguredOnly] = useState(false);
  const [abnormalOnly, setAbnormalOnly] = useState(false);
  const [selected, setSelected] = useState<SubdomainSource>();
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [batchBusy, setBatchBusy] = useState(false);
  const [results, setResults] = useState<Record<string, SourceTest>>({});
  const items = resource.data?.items ?? [];
  const available = resource.data?.proxy_pools.pool?.available_count ?? 0;
  const supported = items.filter(
    (source) =>
      !retired(source) && !["check", "brute"].includes(source.category),
  );
  const filtered = useMemo(
    () =>
      items.filter((source) => {
        if (
          category === "retired"
            ? !retired(source)
            : retired(source) && category !== "all"
        )
          return false;
        if (category === "key" && source.auth_mode !== "required") return false;
        if (
          category === "free" &&
          (source.auth_mode === "required" ||
            ["check", "brute"].includes(source.category))
        )
          return false;
        if (
          category === "check" &&
          !["check", "brute"].includes(source.category)
        )
          return false;
        if (
          configuredOnly &&
          source.auth_mode === "required" &&
          !source.configured
        )
          return false;
        if (
          abnormalOnly &&
          !(source.last_test && !source.last_test.ok) &&
          !source.blocked_reason
        )
          return false;
        return `${source.name} ${source.description}`
          .toLowerCase()
          .includes(keyword.toLowerCase());
      }),
    [items, category, keyword, configuredOnly, abnormalOnly],
  );

  const update = (next: SubdomainSource) =>
    resource.setData((current) =>
      current
        ? {
            ...current,
            items: current.items.map((source) =>
              source.id === next.id ? next : source,
            ),
          }
        : current,
    );
  const operate = async (id: string, action: () => Promise<void>) => {
    setBusyIds((current) => new Set(current).add(id));
    try {
      await action();
    } catch (error) {
      if (error instanceof ApiError && error.status === 412) {
        message.warning("配置版本已变化，已刷新目录，请重新操作");
        void resource.reload();
      } else message.error(errorText(error));
    } finally {
      setBusyIds((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }
  };
  const batch = async () => {
    const enabled = items.filter(
      (source) => source.enabled && !retired(source),
    );
    if (!enabled.length) return;
    setBatchBusy(true);
    try {
      const response = await testSourceBatch(
        enabled.map((source) => source.id),
      );
      setResults((current) => ({
        ...current,
        ...Object.fromEntries(
          response.items
            .filter((item) => item.source_id)
            .map((item) => [item.source_id!, item]),
        ),
      }));
      message.info(
        `检测结束：通过 ${response.ok}，未通过 ${response.failed}，跳过 ${response.skipped}`,
      );
      void resource.reload();
    } catch (error) {
      message.error(errorText(error));
    } finally {
      setBatchBusy(false);
    }
  };
  return (
    <div className="page sources-page">
      <PageHeading
        eyebrow="SOURCE INTEGRATIONS"
        title="子域名源与密钥"
        description="连接可靠的情报来源。密钥安全保存，每个源的能力与状态清晰可见。"
        actions={
          <Button
            type="primary"
            icon={<ExperimentOutlined />}
            loading={batchBusy}
            disabled={
              !available ||
              !items.some((source) => source.enabled && !retired(source))
            }
            onClick={() => void batch()}
          >
            一键批量检测已启用源
          </Button>
        }
      />
      <div className="metric-strip source-metrics">
        <div>
          <span>已启用数据源</span>
          <strong>
            {supported.filter((source) => source.enabled).length}
            <small> / {supported.length}</small>
          </strong>
        </div>
        <div>
          <span>已配密钥源</span>
          <strong>
            {
              supported.filter(
                (source) =>
                  source.auth_mode === "required" && source.configured,
              ).length
            }
            <small>
              {" "}
              /{" "}
              {
                supported.filter((source) => source.auth_mode === "required")
                  .length
              }
            </small>
          </strong>
        </div>
        <div>
          <span>免密可参与源</span>
          <strong>
            {
              supported.filter(
                (source) =>
                  source.auth_mode !== "required" &&
                  source.enabled &&
                  source.eligible,
              ).length
            }
            <small> 个</small>
          </strong>
        </div>
        <div>
          <span>当前可用代理池</span>
          <strong>
            {number(available)}
            <small> 个入口</small>
          </strong>
        </div>
      </div>
      <div className="panel source-directory">
        <div className="source-toolbar">
          <Segmented
            value={category}
            onChange={setCategory}
            options={[
              { label: "全部", value: "all" },
              { label: "需密钥测绘与情报", value: "key" },
              { label: "免密公开源", value: "free" },
              { label: "DNS 与站点轻探", value: "check" },
              { label: "已退役失效源", value: "retired" },
            ]}
          />
          <Button
            type="text"
            icon={<ReloadOutlined />}
            aria-label="刷新源目录"
            loading={resource.loading}
            onClick={() => void resource.reload()}
          />
        </div>
        <div className="source-filters">
          <Input
            allowClear
            prefix={<SearchOutlined />}
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            placeholder="搜索数据源或能力"
            aria-label="搜索数据源"
          />
          <Space size={20}>
            <label>
              <Switch
                size="small"
                checked={configuredOnly}
                onChange={setConfiguredOnly}
              />{" "}
              仅已配置
            </label>
            <label>
              <Switch
                size="small"
                checked={abnormalOnly}
                onChange={setAbnormalOnly}
              />{" "}
              仅异常
            </label>
          </Space>
          <span className="muted">{filtered.length} 个源</span>
        </div>
        {resource.error && (
          <LoadError
            message={resource.error}
            retry={() => void resource.reload()}
          />
        )}
        {resource.loading && !resource.data ? (
          <div className="directory-loading">
            <Skeleton active paragraph={{ rows: 8 }} />
          </div>
        ) : (
          filtered.map((source) => {
            const isRetired = retired(source);
            const result = results[source.id] ?? source.last_test;
            const sourceAvailable =
              source.proxy_mode === "cn_pool"
                ? (resource.data?.proxy_pools.cn_pool?.available_count ?? 0)
                : source.proxy_mode === "overseas_pool"
                  ? (resource.data?.proxy_pools.overseas_pool
                      ?.available_count ?? 0)
                  : available;
            const noProxy = httpSource(source) && sourceAvailable === 0;
            return (
              <div
                className={`source-row${isRetired ? " retired-source" : ""}`}
                key={source.id}
              >
                <span className="source-avatar">
                  {source.auth_mode === "required" ? (
                    <LockOutlined />
                  ) : (
                    <ApiOutlined />
                  )}
                </span>
                <div className="source-identity">
                  <strong>{source.name}</strong>
                  <p>
                    {isRetired
                      ? source.blocked_reason || source.description
                      : source.description}
                  </p>
                </div>
                <div className="source-auth">
                  <Pill
                    tone={
                      isRetired
                        ? "neutral"
                        : source.auth_mode !== "required"
                          ? "neutral"
                          : source.configured
                            ? "success"
                            : "warning"
                    }
                  >
                    {isRetired
                      ? "已退役"
                      : source.auth_mode !== "required"
                        ? "免密"
                        : source.configured
                          ? "已配密钥"
                          : "待配置 Key"}
                  </Pill>
                </div>
                <div className="source-transport">
                  <span className="soft-label">
                    {httpSource(source)
                      ? (proxyLabels[source.proxy_mode] ?? "代理池")
                      : "系统 DNS"}
                  </span>
                </div>
                <div className="source-health">
                  {result ? (
                    <>
                      <span
                        className={`mini-dot ${result.ok ? "dot-success" : "dot-warning"}`}
                      />
                      <span className="numeric">
                        {result.latency_ms == null
                          ? "—"
                          : `${result.latency_ms} ms`}
                      </span>
                      <small>
                        {result.ok
                          ? "正常"
                          : result.status === "skipped"
                            ? "已跳过"
                            : "需关注"}
                      </small>
                    </>
                  ) : (
                    <span className="muted">
                      {isRetired ? "已停止维护" : "未检测"}
                    </span>
                  )}
                </div>
                <Switch
                  size="small"
                  checked={source.enabled && !isRetired}
                  disabled={isRetired || busyIds.has(source.id) || batchBusy}
                  loading={busyIds.has(source.id)}
                  aria-label={`启用 ${source.name}`}
                  onChange={(enabled) =>
                    void operate(source.id, async () =>
                      update(await saveSource(source, { enabled })),
                    )
                  }
                />
                <Space size={6}>
                  <Popover
                    trigger="click"
                    content={
                      result ? (
                        <TestResult result={result} />
                      ) : (
                        <span className="muted">点击后显示检测结果</span>
                      )
                    }
                  >
                    <Button
                      size="small"
                      disabled={
                        isRetired ||
                        noProxy ||
                        batchBusy ||
                        (source.auth_mode === "required" && !source.configured)
                      }
                      loading={busyIds.has(source.id)}
                      onClick={() =>
                        void operate(source.id, async () => {
                          const result = await testSource(source.id, {
                            mode:
                              source.auth_mode === "required"
                                ? "credentials"
                                : "connectivity",
                          });
                          setResults((current) => ({
                            ...current,
                            [source.id]: result,
                          }));
                        })
                      }
                    >
                      测试
                    </Button>
                  </Popover>
                  <Button
                    size="small"
                    disabled={isRetired}
                    onClick={() => setSelected(source)}
                  >
                    配置
                  </Button>
                </Space>
              </div>
            );
          })
        )}
        {!resource.loading && !filtered.length && (
          <div className="directory-empty">
            <p className="muted">没有匹配的数据源</p>
            <Button
              onClick={() => {
                setCategory("all");
                setKeyword("");
                setConfiguredOnly(false);
                setAbnormalOnly(false);
              }}
            >
              重置筛选
            </Button>
          </div>
        )}
        <div className="directory-footnote">
          <LockOutlined />
          <span>
            已保存密钥永不回显。HTTP 走已验证代理池，DNS
            使用系统解析器；候选必须 DNS 验证后入库。
          </span>
          <span>目录 {resource.data?.catalog_version ?? "—"}</span>
        </div>
      </div>
      {selected && (
        <SourceConfiguration
          key={selected.id}
          source={selected}
          available={
            selected.proxy_mode === "cn_pool"
              ? (resource.data?.proxy_pools.cn_pool?.available_count ?? 0)
              : available
          }
          onUpdate={update}
          onClose={() => setSelected(undefined)}
        />
      )}
    </div>
  );
}
