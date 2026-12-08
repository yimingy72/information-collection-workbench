import { useState } from "react";
import { Alert, Button, Drawer, Space } from "antd";
import { syncProxyInventory } from "../api";
import { errorText, Pill } from "./ui";
import type { ProxyInventoryMode, ProxyInventoryResult } from "../types";

const resultTone = (status: string) =>
  status === "failed" ? "danger" : status === "partial" ? "warning" : "success";

export const inventoryStatusLabel = (status: string) =>
  status === "failed" ? "失败" : status === "partial" ? "部分完成" : "完成";

export function ProxyInventory({ mode, count, onClose, onSaved }: {
  mode: ProxyInventoryMode; count: number; onClose: () => void; onSaved: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<ProxyInventoryResult>();
  const label = mode === "add" ? "新增服务端清单节点" : "复查服务端清单已有节点";
  const submit = async () => {
    setError(undefined); setResult(undefined); setBusy(true);
    try { setResult(await syncProxyInventory(mode)); onSaved(); }
    catch (error) { setError(errorText(error)); onSaved(); }
    finally { setBusy(false); }
  };
  return <Drawer title={label} open size={620} onClose={busy ? undefined : onClose} closable={!busy}>
    <div className="drawer-intro">
      <h2>服务端授权清单 · {count} 个节点</h2>
      <p>{mode === "add" ? "仅新增运维清单中尚未入持久池的节点。" : "仅复查运维清单中已在持久池的节点；缺失项不会新增。"}</p>
    </div>
    <p className="field-help">授权由运维预先配置的只读挂载清单限定；无需再次填写节点或 reference，客户端也不能追加地址或更改探测目的地。空清单不读库、不写库、不出站，清单外节点保持原样。</p>
    <p className="field-help">此操作仅经受文件权限保护的本地管理通道开放。浏览器经 SSH 本地转发访问，无需管理密钥；不搜索免费节点，不调用 Hunter，沿用既有检测、冷却与预算。</p>
    <details><summary>同范围本地管理命令</summary>
      <code className="hunter-syntax">python3 scripts/sync_proxy_inventory.py --mode {mode}</code>
      <p className="field-help">在管理 socket 所在的主机、以拥有该 socket 权限的管理员身份执行；容器内使用 python -m app.proxy_inventory_cli --mode {mode}。</p>
    </details>
    {error && <Alert type="error" showIcon title="同步失败" description={error} role="alert" />}
    {result && <div className="configuration-budget" role="status">
      <Space>
        <Pill tone={resultTone(result.status)}>{inventoryStatusLabel(result.status)}</Pill>
        <span className="muted">状态：{result.status}</span>
      </Space>
      <p>清单 {result.unique} · 重复 {result.duplicate} · 已有 {result.existing} · 新增 {result.added} · 检测 {result.checked} · 通过 {result.ok} · 未通过 {result.failed} · 跳过 {result.skipped} · 缺失 {result.missing}</p>
      <p>{result.message}</p>
      {result.errors.map((text) => <p className="field-error" key={text}>{text}</p>)}
    </div>}
    <div className="drawer-sticky-actions"><Space>
      <Button disabled={busy} onClick={onClose}>关闭</Button>
      <Button type="primary" loading={busy} onClick={() => void submit()}>{label}</Button>
    </Space></div>
  </Drawer>;
}
