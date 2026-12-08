import { useEffect, useMemo, useState } from "react";
import {
  Alert,
  App,
  Button,
  Checkbox,
  Drawer,
  Form,
  Input,
  InputNumber,
  Radio,
  Segmented,
  Select,
  Slider,
  Space,
  Switch,
} from "antd";
import {
  ArrowRightOutlined,
  GlobalOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
} from "@ant-design/icons";
import {
  createCollectionRun,
  createSubdomainRun,
  getOverview,
  getSettings,
  getSourceCatalog,
  listIcpDomainRuns,
} from "../api";
import { useResource } from "../hooks/useResource";
import { errorText, LoadError, Pill } from "./ui";
import type { CollectionValues, HistoryKind, SubdomainOptions } from "../types";

export type ScanSeed = {
  kind: HistoryKind;
  target?: string;
  domains?: string[];
};

export function parseDomains(text: string) {
  const valid = new Set<string>();
  const invalid: { line: number; value: string }[] = [];
  let candidates = 0;
  // Report whole lines (or comma-separated entries) instead of splitting
  // "not a domain" into three unrelated tokens.
  text.split(/\r?\n/).forEach((lineText, index) => {
    for (const raw of lineText
      .split(/[,，;；]+/)
      .map((value) => value.trim())
      .filter(Boolean)) {
      candidates += 1;
      try {
        const value = raw.toLowerCase().replace(/^\*\./, "");
        const url = new URL(value.includes("://") ? value : `https://${value}`);
        const domain = url.hostname.replace(/\.$/, "");
        if (
          !["http:", "https:"].includes(url.protocol) ||
          url.username ||
          url.password ||
          url.port ||
          url.pathname !== "/" ||
          url.search ||
          url.hash ||
          domain.length > 253 ||
          !domain.includes(".") ||
          /^\d+(\.\d+){3}$/.test(domain) ||
          !domain
            .split(".")
            .every((label) =>
              /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
            )
        )
          throw new Error();
        valid.add(domain);
      } catch {
        invalid.push({ line: index + 1, value: raw });
      }
    }
  });
  return {
    domains: [...valid],
    invalid,
    duplicates: Math.max(0, candidates - valid.size - invalid.length),
  };
}

function ScanForm({
  seed,
  onClose,
  onCreated,
  onNavigate,
}: {
  seed: ScanSeed;
  onClose: () => void;
  onCreated: (kind: HistoryKind, id: string) => void;
  onNavigate: (path: string) => void;
}) {
  const { message } = App.useApp();
  const [form] = Form.useForm<CollectionValues>();
  const [kind, setKind] = useState(seed.kind);
  const [inputMode, setInputMode] = useState("manual");
  const [domainsText, setDomainsText] = useState(
    seed.domains?.join("\n") ??
      (seed.kind === "subdomain" ? (seed.target ?? "") : ""),
  );
  const [sourceRuns, setSourceRuns] = useState<string[]>([]);
  const [selection, setSelection] = useState<
    "all_enabled" | "free_only" | "custom"
  >("all_enabled");
  const [sourceIds, setSourceIds] = useState<string[]>([]);
  const [dictionary, setDictionary] = useState<
    "off" | "small" | "medium" | "large"
  >("small");
  const [passive, setPassive] = useState(true);
  const [deep, setDeep] = useState(true);
  const [http, setHttp] = useState(true);
  const [checks, setChecks] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string>();
  const depth = Form.useWatch("depth", form) ?? 1;
  const holding = Form.useWatch("holding_percent", form) ?? 0;
  const parsed = useMemo(() => parseDomains(domainsText), [domainsText]);
  const readiness = useResource(async (signal) => {
    const [overview, settings] = await Promise.all([
      getOverview(signal),
      getSettings(signal),
    ]);
    return {
      ready: overview.proxies.ready,
      total: overview.proxies.total,
      routable: overview.proxies.routable,
      notice: settings.proxy_pool_notice ?? "",
    };
  });
  const catalog = useResource(getSourceCatalog);
  const history = useResource((signal) => listIcpDomainRuns(200, signal));
  const ready = (readiness.data?.ready ?? 0) > 0;
  const discoveryEnabled = passive || dictionary !== "off";
  const validSubdomain =
    inputMode === "manual"
      ? parsed.domains.length > 0 &&
        parsed.domains.length <= 200 &&
        parsed.invalid.length === 0
      : sourceRuns.length > 0;
  const canSubmit =
    ready &&
    (kind === "collection" ||
      (validSubdomain &&
        discoveryEnabled &&
        (selection !== "custom" || sourceIds.length > 0)));

  useEffect(() => {
    form.setFieldsValue({
      keyword: seed.kind === "collection" ? (seed.target ?? "") : "",
      providers: ["tianyancha"],
      depth: 1,
      holding_percent: 0,
    });
  }, [form, seed]);

  const submit = async () => {
    if (!canSubmit) return;
    setSubmitError(undefined);
    setSubmitting(true);
    try {
      if (kind === "collection") {
        const values = await form.validateFields();
        const run = await createCollectionRun({
          ...values,
          keyword: values.keyword.trim(),
          providers: ["tianyancha"],
        });
        message.success("扫描已创建");
        onCreated(kind, run.id);
      } else {
        const options: SubdomainOptions = {
          passive,
          brute_force: dictionary !== "off",
          deep_scan: dictionary !== "off" && deep,
          http_probe: http,
          source_selection: {
            mode: selection,
            ...(selection === "custom" ? { source_ids: sourceIds } : {}),
          },
          ...(dictionary !== "off" ? { dictionary } : {}),
          checks: checks ? "web_metadata" : "dns_only",
        };
        const run = await createSubdomainRun({
          domains: inputMode === "manual" ? parsed.domains : [],
          source_run_ids: inputMode === "history" ? sourceRuns : [],
          options,
        });
        message.success("子域名扫描已创建");
        onCreated(kind, run.id);
      }
    } catch (error) {
      if (!(error && typeof error === "object" && "errorFields" in error))
        setSubmitError(errorText(error));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <div className="drawer-intro">
        <span className="eyebrow">NEW INTELLIGENCE SCAN</span>
        <h2>每次发现，从一个目标开始</h2>
        <p>确认授权范围，选择采集策略。任务会在后台持续运行。</p>
      </div>
      <Segmented
        block
        className="scan-kind"
        options={[
          {
            label: (
              <>
                <SafetyCertificateOutlined /> 企业股权 → ICP
              </>
            ),
            value: "collection",
          },
          {
            label: (
              <>
                <GlobalOutlined /> 子域名收集
              </>
            ),
            value: "subdomain",
          },
        ]}
        value={kind}
        onChange={(value) => setKind(value as HistoryKind)}
      />
      {kind === "collection" ? (
        <Form
          form={form}
          layout="vertical"
          requiredMark={false}
          onFinish={() => void submit()}
          className="scan-form"
        >
          <Form.Item
            name="keyword"
            label="企业全称"
            rules={[
              { required: true, whitespace: true, message: "请输入企业全称" },
              { min: 2, max: 200, message: "企业名称应为 2–200 个字符" },
            ]}
          >
            <Input
              autoFocus
              size="large"
              placeholder="例如：示例科技有限公司"
              onPressEnter={() => void submit()}
            />
          </Form.Item>
          <div className="form-source-line">
            <span>企业数据源</span>
            <Pill>天眼查</Pill>
            <small>股权穿透 · 备案核验</small>
          </div>
          <Form.Item
            label="股权穿透深度"
            name="depth"
            className="depth-slider-field"
            extra="1 层仅查询直接投资；层级越深，覆盖范围与耗时越大。"
          >
            <Slider
              min={1}
              max={5}
              marks={{ 1: "1 层", 2: "2 层", 3: "3 层", 4: "4 层", 5: "5 层" }}
            />
          </Form.Item>
          <Form.Item
            label="每层直接持股比例阈值"
            name="holding_percent"
            rules={[{ required: true, message: "请输入持股比例" }]}
            extra="每层直接持股 ≥ X%；0% 查全部投资，100% 仅全资。"
          >
            <InputNumber
              min={0}
              max={100}
              precision={2}
              suffix="%"
              style={{ width: "100%" }}
            />
          </Form.Item>
          <div className="holding-presets">
            <span>快捷档位</span>
            {(
              [
                ["全部 0%", 0],
                ["重要投资 ≥20%", 20],
                ["控股 ≥51%", 51],
                ["全资 100%", 100],
              ] as const
            ).map(([label, value]) => (
              <Button
                key={value}
                size="small"
                type={Number(holding) === value ? "primary" : "default"}
                onClick={() => form.setFieldsValue({ holding_percent: value })}
              >
                {label}
              </Button>
            ))}
          </div>
          {Number(depth) >= 3 && Number(holding) < 20 && (
            <Alert
              type="warning"
              showIcon
              title="预计扫描规模较大"
              description={`当前为 ${depth} 层且持股阈值 ${holding}%，可能扩展出上千家企业并持续较长时间。建议提高阈值（如 ≥20% 或 ≥51%），或确认授权范围无误后再继续。`}
            />
          )}
          <div className="form-note">
            <SafetyCertificateOutlined />
            <span>
              查询企业股权关系与工信部备案，保留完整性证据。分支机构不在本次采集范围内。
            </span>
          </div>
        </Form>
      ) : (
        <div className="scan-form">
          <div className="field-label">目标根域名</div>
          <Radio.Group
            value={inputMode}
            onChange={(event) => setInputMode(event.target.value)}
            options={[
              { label: "手动批量输入", value: "manual" },
              { label: "从 ICP 记录选取", value: "history" },
            ]}
          />
          {inputMode === "manual" ? (
            <div className="domain-input">
              <Input.TextArea
                autoFocus
                rows={5}
                value={domainsText}
                onChange={(event) => setDomainsText(event.target.value)}
                placeholder={"每行一个已授权根域名\nexample.com\nexample.org"}
                className="mono"
                status={
                  parsed.invalid.length || parsed.domains.length > 200
                    ? "error"
                    : undefined
                }
                aria-label="批量根域名"
              />
              <div className="input-summary">
                <span>
                  去重后 <b>{parsed.domains.length}</b> 个有效域名
                </span>
                <span>上限 200 个</span>
              </div>
              {!!parsed.invalid.length && (
                <div className="field-error">
                  {(parsed.invalid.length > 5
                    ? parsed.invalid.slice(0, 5)
                    : parsed.invalid
                  ).map((item) => (
                    <p key={`${item.line}-${item.value}`}>
                      第 {item.line} 行“{item.value}”不是有效根域名
                    </p>
                  ))}
                  {parsed.invalid.length > 5 && (
                    <p>另有 {parsed.invalid.length - 5} 行无效，请逐行检查。</p>
                  )}
                </div>
              )}
              {parsed.domains.length > 200 && (
                <p className="field-error">超出 200 个域名上限，请分批创建。</p>
              )}
            </div>
          ) : (
            <div className="domain-input">
              <Select
                mode="multiple"
                showSearch
                optionFilterProp="label"
                maxCount={50}
                style={{ width: "100%" }}
                placeholder="搜索企业，选择含备案域名的任务"
                value={sourceRuns}
                onChange={setSourceRuns}
                loading={history.loading}
                options={history.data?.items.map((run) => ({
                  value: run.id,
                  label: `${run.keyword} · ${run.domains.length} 个域名`,
                }))}
              />
              <p className="field-help">
                可选最近 200 条 ICP 任务，最多选择 50
                条；更早记录可复制域名手动输入。
              </p>
              {history.error && (
                <LoadError
                  message={history.error}
                  retry={() => void history.reload()}
                />
              )}
            </div>
          )}
          <div className="section-rule" />
          <div className="field-label">
            数据源范围{" "}
            <button
              className="text-link"
              onClick={() => {
                onClose();
                onNavigate("subdomain-sources");
              }}
            >
              配置源与密钥 ↗
            </button>
          </div>
          <Select
            style={{ width: "100%" }}
            value={selection}
            onChange={setSelection}
            options={[
              { label: "全部已启用源", value: "all_enabled" },
              { label: "仅免密源", value: "free_only" },
              { label: "自定义勾选", value: "custom" },
            ]}
          />
          {selection === "custom" && (
            <Checkbox.Group
              className="source-checks"
              value={sourceIds}
              onChange={(value) => setSourceIds(value as string[])}
              options={catalog.data?.items
                .filter(
                  (source) =>
                    source.availability === "supported" && source.enabled,
                )
                .map((source) => ({
                  label: source.name,
                  value: source.id,
                  disabled:
                    source.auth_mode === "required" && !source.configured,
                }))}
            />
          )}
          {catalog.error && (
            <p className="muted">
              源目录尚未加载，可使用默认范围；自定义配置需重试。
            </p>
          )}
          <div className="switch-row">
            <div>
              <strong>被动数据源</strong>
              <p>FOFA、Hunter 与公开被动源；和 DNS 字典至少启用一项</p>
            </div>
            <Switch
              checked={passive}
              aria-label="启用被动数据源"
              onChange={setPassive}
            />
          </div>
          <div className="field-label strategy-label">DNS 字典爆破档位</div>
          <Segmented
            block
            value={dictionary}
            onChange={(value) => setDictionary(value as typeof dictionary)}
            options={[
              { label: "关闭", value: "off" },
              { label: "小型", value: "small" },
              { label: "中型", value: "medium" },
              { label: "大型", value: "large" },
            ]}
          />
          <p className="field-help">
            字典越大，覆盖面与解析耗时越高。DNS 验证使用系统解析器。
          </p>
          {!discoveryEnabled && (
            <p className="field-error">
              被动数据源和 DNS 字典至少启用一项，否则没有可执行的发现手段。
            </p>
          )}
          <div className="switch-row">
            <div>
              <strong>变体衍生</strong>
              <p>基于已发现名称生成候选，仍需 DNS 验证</p>
            </div>
            <Switch
              checked={deep && dictionary !== "off"}
              disabled={dictionary === "off"}
              onChange={setDeep}
            />
          </div>
          <div className="switch-row">
            <div>
              <strong>HTTP 存活探测</strong>
              <p>通过代理检测 80 / 443，不扫描其它端口</p>
            </div>
            <Switch
              checked={http}
              onChange={(value) => {
                setHttp(value);
                if (!value) setChecks(false);
              }}
            />
          </div>
          <div className="switch-row">
            <div>
              <strong>站点元数据轻探</strong>
              <p>提取标题与页面引用，补充资产线索</p>
            </div>
            <Switch
              checked={checks}
              onChange={(value) => {
                setChecks(value);
                if (value) setHttp(true);
              }}
            />
          </div>
        </div>
      )}
      <div className="scan-readiness">
        <div>
          <Pill tone={ready ? "success" : "warning"}>
            {readiness.loading
              ? "正在核验代理"
              : `${readiness.data?.ready ?? 0} / ${readiness.data?.total ?? 0} 个代理就绪`}
          </Pill>
          <Button
            type="text"
            size="small"
            icon={<ReloadOutlined />}
            aria-label="刷新可用代理"
            onClick={() => void readiness.reload()}
          />
        </div>
        <p>
          与顶栏同一口径（已检测可用 / 全部代理）。业务 HTTP
          走代理池；Hunter 出口按服务端配置。
        </p>
        {readiness.data?.notice && (
          <Alert
            type="warning"
            showIcon
            title={readiness.data.notice}
            action={
              <Button
                size="small"
                onClick={() => {
                  onClose();
                  onNavigate("proxies");
                }}
              >
                前往代理池
              </Button>
            }
          />
        )}
        {!ready &&
          !readiness.loading &&
          (readiness.data?.routable ?? 0) > 0 && (
            <p className="field-error">
              全部代理正在冷却或隔离，创建后会等待恢复；建议先前往代理池确认。
            </p>
          )}
        {readiness.error && <p className="field-error">{readiness.error}</p>}
        {!ready && !readiness.loading && (
          <a href="#proxies" onClick={onClose}>
            前往代理池添加并检测 →
          </a>
        )}
      </div>
      {submitError && <Alert type="error" showIcon title={submitError} />}
      <div className="drawer-sticky-actions">
        <Button onClick={onClose}>取消</Button>
        <Button
          type="primary"
          loading={submitting}
          disabled={!canSubmit}
          icon={<ArrowRightOutlined />}
          onClick={() => void submit()}
        >
          创建并查看扫描
        </Button>
      </div>
    </>
  );
}

export function NewScanDrawer({
  seed,
  onClose,
  onCreated,
  onNavigate,
}: {
  seed?: ScanSeed;
  onClose: () => void;
  onCreated: (kind: HistoryKind, id: string) => void;
  onNavigate: (path: string) => void;
}) {
  return (
    <Drawer
      title="新建扫描"
      open={!!seed}
      onClose={onClose}
      size={560}
      className="scan-drawer"
      destroyOnHidden
      styles={{ body: { padding: 24 } }}
    >
      {seed && (
        <ScanForm
          seed={seed}
          onClose={onClose}
          onCreated={onCreated}
          onNavigate={onNavigate}
        />
      )}
    </Drawer>
  );
}
