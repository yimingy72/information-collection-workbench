import { useState } from "react";
import { Button, Drawer, Input, Space } from "antd";
import { ImportOutlined } from "@ant-design/icons";
import { syncProxyInventory } from "../api";
import { errorText, Pill } from "./ui";
import type { ProxyInventoryMode, ProxyInventoryResult } from "../types";

export const inventoryExample = JSON.stringify(
  {
    nodes: [
      {
        proxy_url: "http://proxy.example:8080",
        sources: ["team-inventory"],
        authorization: {
          basis: "owned",
          reference: "CMDB record / change ticket",
        },
      },
    ],
  },
  null,
  2,
);

export function ProxyInventory({
  mode,
  onClose,
  onSaved,
}: {
  mode: ProxyInventoryMode;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [content, setContent] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<ProxyInventoryResult>();
  const label =
    mode === "add" ? "新增授权清单内节点" : "复查授权清单内已有节点";
  const submit = async () => {
    setError(undefined);
    setResult(undefined);
    let manifest: { nodes: unknown[] };
    try {
      manifest = JSON.parse(content);
      if (
        !manifest ||
        Array.isArray(manifest) ||
        Object.keys(manifest).length !== 1 ||
        !Array.isArray(manifest.nodes)
      )
        throw new Error();
    } catch {
      setError("请提交仅含 nodes 数组的 JSON 授权清单");
      return;
    }
    setBusy(true);
    try {
      setResult(await syncProxyInventory(mode, manifest));
      setContent("");
      onSaved();
    } catch (error) {
      setError(errorText(error));
      onSaved(); // A failed request may already have saved some results.
    } finally {
      setBusy(false);
    }
  };
  return (
    <Drawer
      title={label}
      open
      size={620}
      onClose={busy ? undefined : onClose}
      closable={!busy}
    >
      <div className="drawer-intro">
        <h2>仅处理你拥有或明确获授权的节点</h2>
        <p>
          {mode === "add"
            ? "仅检测并新增清单中尚未入持久池的节点，已有节点保留。"
            : "仅复查清单中已在持久池的节点，缺失节点不会新增，冷却与租约继续生效。"}
        </p>
      </div>
      <p className="field-help">
        每项须声明 owned（自有）或 permission（明确授权），并填写权属 / 授权记录
        reference。 来源标签不授予权限；现有导入不视为已授权。最多 1,000 项、1
        MB。空清单不操作，清单外节点不删除。
      </p>
      <label className="file-import">
        <ImportOutlined /> 选择本地 JSON 授权清单
        <input
          type="file"
          accept=".json"
          disabled={busy}
          onChange={async (event) => {
            const file = event.target.files?.[0];
            if (!file) return;
            if (file.size > 1000000) {
              setError("文件超过 1 MB 上限");
              return;
            }
            try {
              setContent(await file.text());
              setError(undefined);
            } catch {
              setError("读取文件失败");
            }
          }}
        />
      </label>
      <Input.TextArea
        rows={13}
        className="mono"
        aria-label="逐节点授权清单"
        value={content}
        placeholder={inventoryExample}
        maxLength={1000000}
        disabled={busy}
        onChange={(event) => setContent(event.target.value)}
      />
      <p className="field-help">
        沿用已有检测与限速，不抓取免费渠道，不调用
        Hunter。清单及凭证不写入浏览器存储。
      </p>
      <details>
        <summary>同范围命令与 JSON 示例</summary>
        <pre className="hunter-syntax">{inventoryExample}</pre>
        <p>将清单保存为本地私密文件后，在仓库根目录执行：</p>
        <code className="hunter-syntax">
          python3 scripts/sync_proxy_inventory.py --manifest
          /secure/proxy-inventory.json --mode {mode} --api-base
          http://127.0.0.1:8000
        </code>
      </details>
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
      {result && (
        <div className="configuration-budget" role="status">
          <Pill tone={result.status === "succeeded" ? "success" : "warning"}>
            {result.status === "succeeded" ? "清单处理完成" : "部分完成"}
          </Pill>
          <p>
            清单 {result.unique} · 重复 {result.duplicate} · 已有{" "}
            {result.existing} · 新增 {result.added}· 复查 / 检测{" "}
            {result.checked} · 通过 {result.ok} · 未通过 {result.failed}· 跳过{" "}
            {result.skipped} · 缺失 {result.missing}
          </p>
          <p>{result.message}</p>
          {result.errors.map((text) => (
            <p className="field-error" key={text}>
              {text}
            </p>
          ))}
        </div>
      )}
      <div className="drawer-sticky-actions">
        <Space>
          <Button disabled={busy} onClick={onClose}>
            关闭
          </Button>
          <Button
            type="primary"
            loading={busy}
            disabled={!content.trim()}
            onClick={() => void submit()}
          >
            {label}
          </Button>
        </Space>
      </div>
    </Drawer>
  );
}
