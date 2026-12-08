import { useRef, useState } from "react";
import {
  Alert,
  App,
  Button,
  Drawer,
  Form,
  Input,
  InputNumber,
  Popconfirm,
  Space,
  Switch,
  Table,
  Tooltip,
} from "antd";
import type { TableProps } from "antd";
import {
  DeleteOutlined,
  EditOutlined,
  PlusOutlined,
  WalletOutlined,
} from "@ant-design/icons";
import {
  createHunterQuery,
  deleteHunterQuery,
  getHunterBalance,
  listHunterQueries,
  updateHunterQuery,
} from "../api";
import { CopyCell, LoadError, Pill, errorText, number } from "./ui";
import { formatDate } from "../formatters";
import { useResource } from "../hooks/useResource";
import type {
  HunterBalance,
  HunterQuery,
  HunterQueryValues,
} from "../types";

/**
 * The backend PUT endpoint uses Pydantic `extra="forbid"` and only accepts
 * these five writable fields. Never spread the view row here: `id`, `running`,
 * `last_run_at`, ... would turn a simple on/off toggle into a 422.
 */
export const hunterQueryPayload = (
  row: Pick<HunterQuery, "syntax" | "label" | "page_size" | "pages">,
  enabled: boolean,
): HunterQueryValues => ({
  syntax: row.syntax,
  label: row.label,
  page_size: row.page_size,
  pages: row.pages,
  enabled,
});

export const hunterEgressLabel = (egress?: string | null) =>
  egress === "direct" ? "本机直连" : egress === "proxy" ? "代理池" : "以服务端配置为准";

export function HunterRules() {
  const { message } = App.useApp();
  const resource = useResource(listHunterQueries);
  const [editor, setEditor] = useState<HunterQuery | "new">();
  const [busy, setBusy] = useState<string>();
  const [balance, setBalance] = useState<HunterBalance>();
  const [error, setError] = useState<string>();
  const retryAction = useRef<(() => void) | undefined>(undefined);
  const operate = async (key: string, action: () => Promise<unknown>) => {
    setBusy(key);
    setError(undefined);
    try {
      await action();
      void resource.reload();
    } catch (error) {
      setError(errorText(error));
      retryAction.current = () => void operate(key, action);
    } finally {
      setBusy(undefined);
    }
  };
  const toggle = async (row: HunterQuery, enabled: boolean) => {
    const payload = hunterQueryPayload(row, enabled);
    const patch = (next: boolean) =>
      resource.setData((current) =>
        current
          ? {
              ...current,
              items: current.items.map((item) =>
                item.id === row.id ? { ...item, enabled: next } : item,
              ),
            }
          : current,
      );
    setBusy(row.id);
    setError(undefined);
    patch(enabled);
    try {
      await updateHunterQuery(row.id, payload);
      message.success(enabled ? "规则已启用，自动调度按计划消耗额度" : "规则已停用");
    } catch (error) {
      patch(!enabled);
      const text = `切换启用失败：${errorText(error)}`;
      setError(text);
      message.error(text);
      retryAction.current = () => void toggle(row, enabled);
    } finally {
      setBusy(undefined);
    }
  };
  const columns: TableProps<HunterQuery>["columns"] = [
    {
      title: "名称 / Hunter 语法",
      width: 360,
      render: (_, row) => (
        <div style={{ minWidth: 0 }}>
          <strong>{row.label || "未命名规则"}</strong>
          <div style={{ marginTop: 4, minWidth: 0 }}>
            <CopyCell value={row.syntax} displayValue={row.syntax} mono />
          </div>
          {row.last_error && (
            <Tooltip title={row.last_error}>
              <small className="field-error truncate">{row.last_error}</small>
            </Tooltip>
          )}
        </div>
      ),
    },
    {
      title: "页数 × 每页",
      width: 100,
      align: "right",
      render: (_, row) => (
        <span className="numeric">
          {row.pages} × {row.page_size}
        </span>
      ),
    },
    {
      title: "最近命中 / 总数",
      width: 120,
      align: "right",
      render: (_, row) => (
        <span className="numeric">
          {number(row.last_hit_count)} / {number(row.last_total)}
        </span>
      ),
    },
    {
      title: "最近拉取",
      dataIndex: "last_run_at",
      width: 128,
      render: (value: string) => (
        <span className="numeric secondary">
          {formatDate(value).slice(5, 16)}
        </span>
      ),
    },
    {
      title: "启用",
      width: 64,
      render: (_, row) => (
        <Switch
          checked={row.enabled}
          size="small"
          disabled={!!busy}
          aria-label={`${row.enabled ? "停用" : "启用"}规则 ${row.label || row.syntax.slice(0, 12)}`}
          onChange={(enabled) => void toggle(row, enabled)}
        />
      ),
    },
    {
      title: "操作",
      width: 96,
      fixed: "right",
      render: (_, row) => (
        <Space size={2}>
          <Button
            size="small"
            type="text"
            icon={<EditOutlined />}
            aria-label={`编辑规则 ${row.label || "未命名规则"}`}
            onClick={() => setEditor(row)}
          />
          <Popconfirm
            title="删除这条 Hunter 语法？"
            onConfirm={() => operate(row.id, () => deleteHunterQuery(row.id))}
          >
            <Button
              type="text"
              danger
              size="small"
              icon={<DeleteOutlined />}
              aria-label={`删除规则 ${row.label || "未命名规则"}`}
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
        <div>
          <h2 className="inline-heading">Hunter 既有规则</h2>
          <p className="muted">
            与子域名源中心共用同一 Hunter Key；既有自动调度会消耗查询额度。授权清单更新不执行这些规则。
          </p>
        </div>
        <Space>
          <Button
            icon={<WalletOutlined />}
            loading={busy === "balance"}
            disabled={!!busy}
            onClick={() =>
              void operate("balance", async () =>
                setBalance(await getHunterBalance()),
              )
            }
          >
            查询账户余额
          </Button>
          <Button
            type="primary"
            icon={<PlusOutlined />}
            onClick={() => setEditor("new")}
          >
            新增语法
          </Button>
        </Space>
      </div>
      {balance && (
        <div className="balance-strip">
          <Pill tone={balance.configured ? "success" : "warning"}>
            {balance.configured ? "已配置共享 Key" : "尚未配置 Key"}
          </Pill>
          <span>
            出口模式 <b>{hunterEgressLabel(balance.egress)}</b>
            <small className="block muted">以服务端 HUNTER_EGRESS_MODE 为准</small>
          </span>
          <span>
            免费剩余 <b>{number(balance.rest_free_point)}</b>
          </span>
          <span>
            当日免费额度 <b>{number(balance.day_free_point)}</b>
            <small className="block muted">免费点数每日刷新</small>
          </span>
          <span>
            权益剩余 <b>{number(balance.rest_equity_point)}</b>
          </span>
        </div>
      )}
      <p className="table-inline-note">
        余额仅在点击时查询，打开设置不会自动消耗额度。
        <a href="#subdomain-sources">前往 Hunter 密钥配置 →</a>
      </p>
      {error && (
        <Alert
          type="error"
          showIcon
          title={error}
          action={
            <Button
              size="small"
              onClick={() => {
                const action = retryAction.current;
                setError(undefined);
                action?.();
              }}
            >
              重试
            </Button>
          }
          closable
          onClose={() => setError(undefined)}
        />
      )}
      {resource.error && (
        <LoadError
          message={resource.error}
          retry={() => void resource.reload()}
        />
      )}
      <Table<HunterQuery>
        rowKey="id"
        dataSource={resource.data?.items ?? []}
        columns={columns}
        loading={resource.loading}
        scroll={{ x: 868 }}
        tableLayout="fixed"
        pagination={{ defaultPageSize: 20 }}
        expandable={{
          columnWidth: 28,
          expandedRowRender: (row) => (
            <pre
              className="hunter-syntax"
              style={{ margin: 0, whiteSpace: "pre-wrap" }}
            >
              {row.syntax}
            </pre>
          ),
        }}
      />
      {editor && (
        <Drawer
          title={editor === "new" ? "新增 Hunter 语法" : "编辑 Hunter 语法"}
          size={520}
          open
          onClose={() => setEditor(undefined)}
        >
          <Form
            layout="vertical"
            initialValues={
              editor === "new"
                ? {
                    label: "",
                    syntax: "",
                    pages: 1,
                    page_size: 10,
                    enabled: true,
                  }
                : hunterQueryPayload(editor, editor.enabled)
            }
            onFinish={(values: HunterQueryValues) =>
              void operate("save", async () => {
                const payload = hunterQueryPayload(
                  {
                    syntax: values.syntax,
                    label: values.label ?? "",
                    page_size: Number(values.page_size),
                    pages: Number(values.pages),
                  },
                  Boolean(values.enabled),
                );
                if (editor === "new") await createHunterQuery(payload);
                else await updateHunterQuery(editor.id, payload);
                setEditor(undefined);
                message.success("语法已保存");
              })
            }
          >
            <Form.Item name="label" label="规则名称" rules={[{ max: 120 }]}>
              <Input placeholder="便于识别的名称" />
            </Form.Item>
            <Form.Item
              name="syntax"
              label="Hunter 查询语法"
              rules={[
                {
                  required: true,
                  whitespace: true,
                  message: "请输入 Hunter 语法",
                },
                { max: 4000 },
              ]}
            >
              <Input.TextArea
                rows={5}
                className="mono"
                placeholder={'protocol="socks5" && ip.country="CN"'}
              />
            </Form.Item>
            <div className="form-two-columns">
              <Form.Item
                name="pages"
                label="页数（1–5）"
                rules={[{ required: true }]}
              >
                <InputNumber min={1} max={5} />
              </Form.Item>
              <Form.Item
                name="page_size"
                label="每页条数（1–50）"
                rules={[{ required: true }]}
              >
                <InputNumber min={1} max={50} />
              </Form.Item>
            </div>
            <Form.Item name="enabled" label="自动调度" valuePropName="checked">
              <Switch />
            </Form.Item>
            {error && <p className="field-error">{error}</p>}
            <div className="drawer-sticky-actions">
              <Button onClick={() => setEditor(undefined)}>取消</Button>
              <Button
                type="primary"
                htmlType="submit"
                loading={busy === "save"}
              >
                保存语法
              </Button>
            </div>
          </Form>
        </Drawer>
      )}
    </>
  );
}
