const assert = require("node:assert/strict");
const test = require("node:test");
const Module = require("node:module");
const path = require("node:path");
const { buildSync } = require("esbuild");

// Compile the local TSX module with the existing Vite toolchain and load it in
// Node. Only pure exported helpers are exercised; nothing is rendered.
let counter = 0;
function loadModule(relative) {
  const entry = path.resolve(__dirname, "..", relative);
  const built = buildSync({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    jsx: "automatic",
    packages: "external",
  });
  const filename = entry.replace(/\.tsx$/, `.test-${++counter}.cjs`);
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = Module._nodeModulePaths(path.dirname(entry));
  compiled._compile(built.outputFiles[0].text, filename);
  return compiled.exports;
}

const hunter = loadModule("src/components/HunterRules.tsx");
const nodes = loadModule("src/components/ProxyNodes.tsx");
const proxiesPage = loadModule("src/pages/ProxySettingsPage.tsx");
const channels = loadModule("src/components/ProxyChannels.tsx");
const sourcesPage = loadModule("src/pages/SubdomainSourcesPage.tsx");

const hunterRow = {
  id: "2a1b8df7-1111-4d3a-9e33-123456789abc",
  syntax: 'protocol="socks5" && ip.country="CN"',
  label: "国内 SOCKS5",
  page_size: 10,
  pages: 2,
  enabled: true,
  running: false,
  last_run_at: "2026-12-08T02:00:00Z",
  last_hit_count: 12,
  last_total: 300,
  last_error: "",
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-08T02:00:00Z",
};

test("Hunter 启用开关只提交后端允许的 5 个字段", () => {
  const payload = hunter.hunterQueryPayload(hunterRow, false);
  assert.deepEqual(Object.keys(payload).sort(), [
    "enabled",
    "label",
    "page_size",
    "pages",
    "syntax",
  ]);
  assert.equal(payload.enabled, false);
  assert.equal(payload.syntax, hunterRow.syntax);
  for (const forbidden of [
    "id",
    "running",
    "last_run_at",
    "last_hit_count",
    "last_total",
    "last_error",
    "created_at",
    "updated_at",
  ])
    assert.equal(forbidden in payload, false, `${forbidden} must not be sent`);
  assert.equal(hunter.hunterQueryPayload(hunterRow, true).enabled, true);
});

test("Hunter 余额出口模式标注直连与代理池", () => {
  assert.equal(hunter.hunterEgressLabel("direct"), "本机直连");
  assert.equal(hunter.hunterEgressLabel("proxy"), "代理池");
  assert.equal(hunter.hunterEgressLabel(undefined), "以服务端配置为准");
});

const savedNode = {
  scheme: "http",
  host: "10.1.2.3",
  port: 8080,
  username: "scanner",
  has_password: true,
  enabled: true,
};

const keepDraft = {
  scheme: "http",
  host: "10.1.2.3",
  port: 9090,
  username: "scanner",
  password: "",
  enabled: true,
  mode: "keep",
};

test("手动代理编辑默认保留已保存密码，不再发送空密码", () => {
  const plan = nodes.planManualProxyEdit(savedNode, keepDraft);
  assert.equal(plan.action, "update");
  assert.equal(plan.body.keep_password, true);
  assert.equal(plan.body.proxy_url, "http://scanner@10.1.2.3:9090");
  assert.equal(plan.body.proxy_url.includes("password"), false);
  assert.equal(plan.clearsPassword, false);
  assert.equal("keep_password" in plan.body, true);
});

test("只切换启用状态时走 toggle 接口，凭证完全不经过请求体", () => {
  const plan = nodes.planManualProxyEdit(savedNode, {
    ...keepDraft,
    port: 8080,
    enabled: false,
  });
  assert.equal(plan.action, "toggle");
  assert.equal(plan.body, undefined);
  assert.equal(plan.clearsPassword, false);
});

test("显式替换密码时发送新凭证且不带 keep_password", () => {
  const plan = nodes.planManualProxyEdit(savedNode, {
    scheme: "socks5",
    host: "10.1.2.3",
    port: 1080,
    username: "scanner",
    password: "p@ss:word",
    enabled: true,
    mode: "replace",
  });
  assert.equal(plan.action, "update");
  assert.equal("keep_password" in plan.body, false);
  assert.equal(plan.body.proxy_url, "socks5://scanner:p%40ss%3Aword@10.1.2.3:1080");
  assert.equal(plan.clearsPassword, false);
});

test("清空已有密码必须显式发送 clear_password", () => {
  const plan = nodes.planManualProxyEdit(savedNode, {
    ...keepDraft,
    port: 8080,
    mode: "replace",
  });
  assert.equal(plan.action, "update");
  assert.equal(plan.clearsPassword, true);
  assert.equal(plan.body.clear_password, true);
  assert.equal("keep_password" in plan.body, false);
  assert.equal(plan.body.proxy_url, "http://scanner@10.1.2.3:8080");
  const noPassword = nodes.planManualProxyEdit(
    { ...savedNode, has_password: false },
    { ...keepDraft, password: "", mode: "replace" },
  );
  assert.equal(noPassword.clearsPassword, false);
  assert.equal("clear_password" in noPassword.body, false);
});

test("手动入口状态筛选覆盖 testing 与派生的 cooling", () => {
  const values = nodes.manualStatusOptions.map((option) => option.value);
  for (const value of ["ok", "testing", "configured", "error", "dead", "cooling"])
    assert.ok(values.includes(value), `${value} filter missing`);
  assert.equal(nodes.manualStatusLabels.testing, "检测中");
  assert.equal(
    nodes.matchManualStatus({ status: "testing", cooldown_seconds: 0 }, "testing"),
    true,
  );
  assert.equal(
    nodes.matchManualStatus({ status: "ok", cooldown_seconds: 12 }, "cooling"),
    true,
  );
  assert.equal(
    nodes.matchManualStatus({ status: "ok", cooldown_seconds: 0 }, "cooling"),
    false,
  );
  assert.equal(
    nodes.matchManualStatus({ status: "dead", cooldown_seconds: 0 }, ""),
    true,
  );
});

test("批测 429/409 归类为冷却跳过，502 才是失败", () => {
  assert.equal(nodes.classifyProbeStatus(429), "cooling");
  assert.equal(nodes.classifyProbeStatus(409), "cooling");
  assert.equal(nodes.classifyProbeStatus(502), "failed");
  assert.equal(nodes.classifyProbeStatus(503), "failed");
  assert.equal(nodes.classifyProbeStatus(undefined), "failed");
  assert.equal(nodes.cooldownSecondsFromMessage("请等待 16 秒后重试"), 16);
  assert.equal(nodes.cooldownSecondsFromMessage("共享冷却中"), undefined);
});

test("代理来源与运行状态使用中文映射", () => {
  assert.equal(nodes.proxySourceLabel("hunter"), "Hunter 精准代理");
  assert.equal(nodes.proxySourceLabel("maximilianfeix"), "全网免费代理聚合");
  assert.equal(nodes.proxySourceLabel("manual"), "手动入口");
  assert.equal(nodes.proxySourceLabel("unknown-source"), "unknown-source");
  assert.equal(proxiesPage.proxyRunStatusLabel("done"), "完成");
  assert.equal(proxiesPage.proxyRunStatusLabel("succeeded"), "完成");
  assert.equal(proxiesPage.proxyRunPhaseLabel("done"), "完成");
  assert.equal(
    proxiesPage.proxyRunScopeLabel({
      phase: "probing",
      source_ids: ["hunter", "maximilianfeix"],
    }),
    "既有来源任务 · Hunter 精准代理 / 全网免费代理聚合",
  );
  assert.equal(
    proxiesPage.proxyRunScopeLabel({ phase: "inventory_add" }),
    "新增授权清单内节点",
  );
});

test("批量导入结果按新增通过 / 冷却待复检 / 失败跳过分类", () => {
  const notProbed = nodes.summarizeProxyImport(
    { added: 4, duplicates: 2, invalid: 1 },
    false,
  );
  assert.equal(notProbed.addedThrough, null);
  assert.equal(notProbed.coolingKept, null);
  assert.equal(notProbed.skipped, 3);
  const probed = nodes.summarizeProxyImport(
    { added: 4, duplicates: 2, invalid: 1, failed: 1 },
    true,
  );
  assert.equal(probed.addedThrough, 4);
  assert.equal(probed.coolingKept, 0);
  assert.equal(probed.skipped, 4);
  const deferred = nodes.summarizeProxyImport(
    { added: 4, duplicates: 2, invalid: 1, failed: 0, deferred_cooldown: 3 },
    true,
  );
  assert.equal(deferred.addedThrough, 1);
  assert.equal(deferred.coolingKept, 3);
  assert.equal(deferred.skipped, 3);
  const serverDeferred = nodes.summarizeProxyImport(
    { added: 4, duplicates: 1, invalid: 0, deferred_cooldown: 2 },
    false,
  );
  assert.equal(serverDeferred.addedThrough, 2);
  assert.equal(serverDeferred.coolingKept, 2);
  assert.equal(serverDeferred.skipped, 1);
});

test("代理来源刷新间隔按人类可读单位显示", () => {
  assert.equal(channels.formatRefreshSeconds(300), "5 分钟");
  assert.equal(channels.formatRefreshSeconds(7200), "2 小时");
  assert.equal(channels.formatRefreshSeconds(604800), "7 天");
  assert.equal(channels.formatRefreshSeconds(901), "901 秒");
  assert.equal(
    channels.proxyChannelSourceLabel({
      id: "maximilianfeix",
      label: "maximilianfeix",
      kind: "public_list",
    }),
    "全网免费代理聚合",
  );
  assert.equal(channels.proxyChannelStatusLabel("done"), "完成");
});

const sourceBase = {
  id: "fofa",
  name: "FOFA",
  availability: "public",
  auth_mode: "required",
  network_transport: "https",
  proxy_mode: "pool",
  configured: false,
  enabled: true,
  eligible: false,
  blocked_reason: "not_configured",
};

test("数据源 blocked_reason 映射为可读原因与操作提示", () => {
  assert.equal(sourcesPage.blockedReasonLabel("not_configured"), "缺密钥");
  assert.equal(sourcesPage.blockedReasonLabel("proxy_unavailable"), "缺可用代理");
  assert.equal(sourcesPage.blockedReasonLabel("disabled"), "已停用");
  assert.equal(sourcesPage.blockedReasonLabel("retired"), "已退役");
  assert.match(
    sourcesPage.sourceTestBlocker(sourceBase, 0),
    /缺少密钥/,
  );
  assert.match(
    sourcesPage.sourceTestBlocker(
      { ...sourceBase, configured: true, blocked_reason: null },
      0,
    ),
    /代理池没有可用入口/,
  );
  assert.match(
    sourcesPage.sourceTestBlocker(
      { ...sourceBase, configured: true, credential_error: "主密钥不匹配" },
      5,
    ),
    /无法解密/,
  );
  assert.equal(
    sourcesPage.sourceTestBlocker(
      { ...sourceBase, configured: true, blocked_reason: null },
      5,
    ),
    undefined,
  );
  assert.match(
    sourcesPage.sourceTestBlocker(
      { ...sourceBase, availability: "retired", configured: true },
      5,
    ),
    /已退役/,
  );
});

test("配置抽屉按表单选择计算代理池可用数", () => {
  const pools = { pool: { available_count: 7 }, cn_pool: { available_count: 2 } };
  assert.equal(sourcesPage.poolAvailability(sourceBase, pools), 7);
  assert.equal(sourcesPage.poolAvailability(sourceBase, pools, "cn_pool"), 2);
  assert.equal(
    sourcesPage.poolAvailability(
      { ...sourceBase, network_transport: "system_dns" },
      pools,
    ),
    0,
  );
});
