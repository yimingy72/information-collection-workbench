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

function render(stageStatus, runStatus = "partial", completeness = {}) {
  return renderToStaticMarkup(React.createElement(PipelineMonitor, {
    kind: "collection", run: { status: runStatus }, stale: false,
    pipeline: { observed_at: "2026-12-07T00:00:00Z",
      stages: [{ id: "investment", label: "投资", status: stageStatus, unit: "page", completed: 1, total: 1,
        total_known: true }],
      completeness: { complete: false, pending_items: 0, incomplete_items: 5, ...completeness } },
  }));
}

for (const [status, label, tone] of [
  ["complete", "已完成", "success"], ["succeeded", "已完成", "success"],
  ["incomplete", "部分完成", "warning"], ["partial", "部分完成", "warning"],
  ["failed", "失败", "danger"], ["running", "处理中", "info"], ["draining", "处理中", "info"],
  ["cooling", "冷却等待", "warning"], ["waiting", "冷却等待", "warning"],
  ["skipped", "已跳过", "neutral"], ["pending", "等待中", "neutral"], ["queued", "等待中", "neutral"],
]) {
  test(`stage ${status} renders ${label}`, () => {
    const html = render(status);
    assert.ok(html.includes(label));
    assert.ok(html.includes(`pill-${tone}`));
    assert.ok(!html.includes("完整性核对中"));
  });
}

test("completeness copy follows terminal task state and includes pending gaps", () => {
  assert.ok(render("running", "running", { complete: true }).includes("完整性核对中"));
  assert.ok(render("complete", "succeeded", { complete: true }).includes("完整性核对通过"));
  assert.ok(render("incomplete", "partial", { pending_items: 2 }).includes("已结束 · 7 项不完整"));
});
