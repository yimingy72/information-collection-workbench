const assert = require("node:assert/strict");
const test = require("node:test");
const Module = require("node:module");
const path = require("node:path");
const { buildSync } = require("esbuild");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");

function load(relative) {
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
  });
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = Module._nodeModulePaths(path.dirname(filename));
  compiled._compile(built.outputFiles[0].text, filename);
  return compiled.exports;
}

const { formatHoldingPercent, formatPercent } = load("src/formatters.ts");
const { exportQuery } = load("src/export.ts");
const { PipelineMonitor } = load("src/components/PipelineMonitor.tsx");
const { dedupeTaskNotes } = load("src/pages/TaskDetailPage.tsx");
const { filterAndSortInvestments } = load("src/components/CollectionResults.tsx");

test("formatHoldingPercent renders 比例未知 for nullish values and preserves numbers", () => {
  assert.equal(formatHoldingPercent(null), "比例未知");
  assert.equal(formatHoldingPercent(undefined), "比例未知");
  assert.equal(formatHoldingPercent(""), "比例未知");
  assert.equal(formatHoldingPercent(0), "0%");
  assert.equal(formatHoldingPercent(51.25), "51.25%");
  assert.equal(formatPercent(null), "—");
});

test("exportQuery writes 比例未知 for unknown holding_percent without partial marking on succeeded run", () => {
  const originalBlob = globalThis.Blob;
  const originalDocument = globalThis.document;
  const originalCreate = globalThis.URL.createObjectURL;
  const originalRevoke = globalThis.URL.revokeObjectURL;

  const captured = { xml: "", download: "" };
  globalThis.Blob = class {
    constructor(parts) {
      captured.xml = parts.join("");
    }
  };
  globalThis.URL.createObjectURL = () => "blob:mock";
  globalThis.URL.revokeObjectURL = () => {};
  globalThis.document = {
    createElement: () => ({
      href: "",
      download: "",
      click() {
        captured.download = this.download;
      },
    }),
  };

  try {
    exportQuery(
      {
        run: {
          id: "run-1",
          keyword: "中国烟草总公司",
          provider: "tianyancha",
          providers: ["tianyancha"],
          depth: 3,
          holding_percent: 51,
          include_branches: false,
          fields: ["invest"],
          status: "succeeded",
          attempts: 1,
          progress: 618,
          total: 618,
          icp_cache_hits: 0,
          icp_live_queries: 1352,
          error: null,
          created_at: "2026-12-08T00:00:00Z",
        },
        investments: [
          {
            parent_name: "中国烟草总公司",
            child_name: "未知比例子公司",
            holding_percent: null,
            holding_unknown: true,
            depth: 1,
            source: "天眼查",
          },
          {
            parent_name: "中国烟草总公司",
            child_name: "控股子公司",
            holding_percent: 100,
            holding_unknown: false,
            depth: 1,
            source: "天眼查",
          },
        ],
        shareholders: [],
        icp_records: [],
        source_errors: [],
        unknown_holding_percent_count: 1,
        relationship_cursor: 2,
        result_cursor: 0,
      },
      { partial: false, status: "succeeded", mode: "complete" },
    );
    assert.equal(captured.download, "中国烟草总公司-查询结果.xls");
    assert.ok(captured.xml.includes("比例未知"));
    assert.ok(captured.xml.includes("100%"));
    assert.ok(!captured.xml.includes("导出说明"));
  } finally {
    globalThis.Blob = originalBlob;
    globalThis.document = originalDocument;
    globalThis.URL.createObjectURL = originalCreate;
    globalThis.URL.revokeObjectURL = originalRevoke;
  }
});

test("pipeline stays complete and clean when unknown_holding_percent_count is nonzero", () => {
  const html = renderToStaticMarkup(
    React.createElement(PipelineMonitor, {
      kind: "collection",
      stale: false,
      run: { status: "succeeded", error: null },
      pipeline: {
        observed_at: "2026-12-08T12:00:00Z",
        unknown_holding_percent_count: 55,
        stages: [
          { id: "discovery", label: "企业发现", status: "complete", unit: "source", completed: 1, total: 1, total_known: true, zero: 0, failed: 0 },
          { id: "investment", label: "企业股权穿透", status: "complete", unit: "page", completed: 618, total: 618, total_known: true, zero: 118, failed: 0 },
          { id: "icp", label: "ICP备案", status: "complete", unit: "company", completed: 1352, total: 1352, total_known: true, zero: 1200, failed: 0 },
          { id: "persist", label: "结果落库", status: "complete", unit: "row", completed: 1500, total: 1500, total_known: true, zero: 0, failed: 0 },
        ],
        completeness: { complete: true, pending_items: 0, incomplete_items: 0, details: [] },
      },
    }),
  );
  assert.ok(html.includes("完整性核对通过"));
  assert.equal((html.match(/step-complete/g) || []).length, 4);
  assert.ok(!html.includes("部分完成"));
  assert.ok(!html.includes("不完整"));
  assert.ok(!html.includes("投资总量核验"));
});

test("filterAndSortInvestments supports unknown holding filter and places unknowns last when sorting", () => {
  const rows = [
    { parent_name: "A", child_name: "未知A", holding_percent: null, depth: 1, source: "天眼查" },
    { parent_name: "A", child_name: "控股60", holding_percent: 60, depth: 1, source: "天眼查" },
    { parent_name: "A", child_name: "参股10", holding_percent: 10, depth: 2, source: "天眼查" },
  ];
  assert.deepEqual(
    filterAndSortInvestments(rows, { holdingFilter: "unknown" }).map((r) => r.child_name),
    ["未知A"],
  );
  assert.deepEqual(
    filterAndSortInvestments(rows, { holdingFilter: "51" }).map((r) => r.child_name),
    ["控股60"],
  );
  assert.deepEqual(
    filterAndSortInvestments(rows, { sort: { key: "holding_percent", order: "descend" } }).map((r) => r.child_name),
    ["控股60", "参股10", "未知A"],
  );
  assert.deepEqual(
    filterAndSortInvestments(rows, { sort: { key: "holding_percent", order: "ascend" } }).map((r) => r.child_name),
    ["参股10", "控股60", "未知A"],
  );
});

test("dedupeTaskNotes avoids repeating source_errors already present in run.error", () => {
  assert.deepEqual(dedupeTaskNotes(null, []), []);
  assert.deepEqual(
    dedupeTaskNotes("天眼查：错误1；ICP备案：2 家失败", ["天眼查：错误1"]),
    ["天眼查：错误1；ICP备案：2 家失败"],
  );
  assert.deepEqual(
    dedupeTaskNotes("天眼查：错误1", ["天眼查：错误1", "天眼查：补充错误2"]),
    ["天眼查：错误1", "天眼查：补充错误2"],
  );
});
