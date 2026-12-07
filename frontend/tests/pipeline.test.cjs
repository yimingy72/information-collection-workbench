const assert = require("node:assert/strict");
const test = require("node:test");
const Module = require("node:module");
const path = require("node:path");
const { buildSync } = require("esbuild");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");

// Bundle only local TSX. Exercise the real component using the existing Vite
// toolchain and Node's test runner, without adding a browser/test dependency.
const filename = path.resolve(__dirname, "../pipeline-test.cjs");
const built = buildSync({ entryPoints: [path.resolve(__dirname, "../src/components/PipelineMonitor.tsx")],
  bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic",
  packages: "external" });
const compiled = new Module(filename, module);
compiled.filename = filename;
compiled.paths = Module._nodeModulePaths(path.dirname(filename));
compiled._compile(built.outputFiles[0].text, filename);
const { PipelineMonitor } = compiled.exports;

function render(stageStatus, runStatus = "partial", completeness = {}, stage = {}) {
  return renderToStaticMarkup(React.createElement(PipelineMonitor, {
    kind: "collection", run: { status: runStatus }, stale: false,
    pipeline: { observed_at: "2026-12-07T00:00:00Z",
      stages: [{ id: "investment", label: "投资", status: stageStatus, unit: "page", completed: 1, total: 1,
        total_known: true, ...stage }],
      completeness: { complete: false, pending_items: 0, incomplete_items: 5, ...completeness } },
  }));
}

for (const [status, label, tone] of [
  ["complete", "已完成", "success"], ["succeeded", "已完成", "success"],
  ["incomplete", "部分完成", "warning"], ["partial", "部分完成", "warning"],
  ["failed", "失败", "danger"], ["running", "处理中", "info"], ["draining", "处理中", "info"],
  ["cooling", "冷却等待", "warning"], ["waiting", "冷却等待", "warning"],
  ["skipped", "已跳过", "neutral"], ["pending", "等待中", "neutral"], ["queued", "等待中", "neutral"],
  ["unknown", "待核验", "neutral"],
]) {
  test(`stage ${status} renders ${label}`, () => {
    const html = render(status);
    assert.ok(html.includes(label));
    assert.ok(html.includes(`pill-${tone}`));
    assert.ok(!html.includes("完整性核对中"));
  });
}

test("completeness copy follows terminal task state and supports old API snapshots", () => {
  assert.ok(render("running", "running", { complete: true }).includes("完整性核对中"));
  assert.ok(render("complete", "succeeded", { complete: true }).includes("完整性核对通过"));
  const legacy = render("incomplete", "partial", { pending_items: 2 });
  assert.ok(legacy.includes("已结束 · 完整性未通过，详见任务记录"));
  assert.ok(!legacy.includes("7 项不完整"));
});

test("failure details keep investment pages and ICP companies separate", () => {
  const html = render("incomplete", "partial", {
    incomplete_items: 249,
    details: [
      { id: "investment", label: "投资分页", unit: "page", incomplete_items: 5 },
      { id: "icp", label: "ICP备案", unit: "company", incomplete_items: 239 },
    ],
  });
  assert.ok(html.includes("投资分页 5 页不完整"));
  assert.ok(html.includes("ICP备案 239 家不完整"));
  assert.ok(!html.includes("249 项"));
});

test("processed roots and complete, partial, failed source executions have different labels", () => {
  const html = render("incomplete", "partial", {
    details: [
      { id: "subdomain_sources", label: "来源执行", unit: "source_execution", incomplete_items: 20 },
      { id: "warnings", label: "覆盖警告（可能与来源重叠）", unit: "warning", incomplete_items: 19 },
    ],
  }, { id: "subdomain_sources", label: "根域来源收集", unit: "root", completed: 3, total: 3,
    source_counts: { complete: 7, partial: 1, failed: 19 } });
  assert.ok(html.includes("已处理"));
  assert.ok(html.includes("个根域"));
  assert.ok(html.includes("完整 7 · 部分 1 · 失败 19"));
  assert.ok(html.includes("来源执行 20 次不完整"));
  assert.ok(html.includes("覆盖警告（可能与来源重叠） 19 条"));
  assert.ok(!html.includes("39 项"));
  assert.ok(!html.includes("已完成"));
});

test("pending items retain their units on running and cancelled tasks", () => {
  const details = [{ id: "icp", label: "ICP备案", unit: "company", pending_items: 2 }];
  assert.ok(render("running", "running", { details }).includes("完整性核对中 · ICP备案 2 家待处理"));
  assert.ok(render("incomplete", "cancelled", { details }).includes("已结束 · ICP备案 2 家待处理"));
});
