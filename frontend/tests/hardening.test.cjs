const assert = require("node:assert/strict");
const test = require("node:test");
const Module = require("node:module");
const path = require("node:path");
const { buildSync } = require("esbuild");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");

function load(relative, extra = {}) {
  const filename = path.resolve(__dirname, `../.test-${path.basename(relative)}.cjs`);
  const built = buildSync({
    entryPoints: [path.resolve(__dirname, "..", relative)],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    jsx: "automatic",
    packages: "external",
    loader: { ".css": "empty" },
    ...extra,
  });
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = Module._nodeModulePaths(path.dirname(filename));
  compiled._compile(built.outputFiles[0].text, filename);
  return compiled.exports;
}

const { exportPlan } = load("src/export.ts");
const { HealthBar, healthBuckets } = load("src/components/ui.tsx");
const {
  STREAM_RETRY_LIMIT,
  PIPELINE_REFRESH_MS,
  isGoneStatus,
  streamRetryDelay,
} = load("src/hooks/useTaskStream.ts");
const { resolveRoute } = load("src/App.tsx");
const { parseDomains } = load("src/components/NewScanDrawer.tsx");
const {
  describeSkippedSources,
  skipReasonLabel,
  warningEntries,
} = load("src/components/SubdomainResults.tsx");

test("export labels only call terminal success complete", () => {
  assert.equal(exportPlan("succeeded").label, "导出完整 Excel");
  assert.equal(exportPlan("succeeded").partial, false);
  assert.equal(exportPlan("running").label, "导出当前快照");
  assert.equal(exportPlan("queued").label, "导出当前快照");
  for (const status of ["partial", "failed", "cancelled"]) {
    const plan = exportPlan(status);
    assert.equal(plan.label, "导出部分结果");
    assert.equal(plan.partial, true);
    assert.equal(plan.suffix, "-partial");
    assert.ok(!plan.success.includes("完整 Excel"));
  }
  assert.ok(exportPlan("succeeded").success.includes("完整 Excel"));
});

test("health buckets always add up to the displayed total", () => {
  const health = {
    total: 78,
    routable: 76,
    ready: 74,
    cooling: 1,
    probing: 1,
    dead: 1,
    disabled: 0,
    cn_ready: 60,
    global_ready: 20,
  };
  const buckets = healthBuckets(health);
  assert.equal(buckets.unclassified, 1);
  assert.equal(buckets.total, 78);
  assert.equal(
    buckets.pieces.reduce((sum, [, count]) => sum + count, 0),
    78,
  );
  const html = renderToStaticMarkup(React.createElement(HealthBar, { health }));
  assert.ok(html.includes("未验证/异常"));
  assert.ok(html.includes("78"));
});

test("SSE hardening stops on 404/410 and caps reconnects", () => {
  assert.equal(STREAM_RETRY_LIMIT, 3);
  assert.equal(PIPELINE_REFRESH_MS, 4000);
  assert.equal(streamRetryDelay(0), 1000);
  assert.equal(streamRetryDelay(1), 2000);
  assert.equal(streamRetryDelay(2), 4000);
  assert.equal(streamRetryDelay(9), 8000);
  assert.equal(isGoneStatus(404), true);
  assert.equal(isGoneStatus(410), true);
  assert.equal(isGoneStatus(500), false);
});

test("unknown hash routes render an explicit not-found route", () => {
  assert.equal(resolveRoute("#not-a-real-route"), "not-found");
  assert.equal(resolveRoute("#/typo/path"), "not-found");
  assert.equal(resolveRoute("#/overview"), "overview");
  assert.equal(resolveRoute("#tasks?status=succeeded&range=today"), "tasks?status=succeeded&range=today");
  assert.equal(resolveRoute("#tasks/collection/abc"), "tasks/collection/abc");
  assert.equal(resolveRoute("#results/abc"), "tasks/collection/abc");
  assert.equal(resolveRoute("#dashboard"), "tasks");
  assert.equal(resolveRoute("#proxy-settings"), "proxies");
});

test("domain validation reports the original line, not space-split words", () => {
  const parsed = parseDomains(
    "example.com\nnot a domain\nhttp://example.com/path",
  );
  assert.deepEqual(parsed.domains, ["example.com"]);
  assert.equal(parsed.invalid.length, 2);
  assert.deepEqual(parsed.invalid[0], { line: 2, value: "not a domain" });
  assert.equal(parsed.invalid[1].line, 3);
  const duplicate = parseDomains("example.com\nexample.com");
  assert.equal(duplicate.domains.length, 1);
  assert.equal(duplicate.duplicates, 1);
});

test("skipped sources keep structured ids and readable reasons", () => {
  assert.equal(skipReasonLabel("not_configured"), "未配置密钥");
  assert.equal(skipReasonLabel("proxy_unavailable"), "无可用代理");
  const rows = describeSkippedSources({
    skipped_sources: [
      { source_id: "fofa", reason: "not_configured" },
      { source_id: "hunter", reason: "proxy_unavailable" },
    ],
  });
  assert.deepEqual(rows, [
    { sourceId: "fofa", reason: "未配置密钥" },
    { sourceId: "hunter", reason: "无可用代理" },
  ]);
  const entries = warningEntries({
    root_domain: "example.com",
    status: "partial",
    reason: "source timeout",
  });
  assert.deepEqual(
    entries.map((entry) => entry.label),
    ["根域名", "状态", "原因"],
  );
});
