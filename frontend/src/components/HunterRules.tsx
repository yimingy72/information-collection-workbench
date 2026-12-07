import { useState } from "react";
import {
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
  runHunterQuery,
  updateHunterQuery,
} from "../api";
import { LoadError, Pill, errorText, number } from "./ui";
import { formatDate } from "../formatters";
import { useResource } from "../hooks/useResource";
import type { HunterBalance, HunterQuery, HunterQueryValues } from "../types";

export function HunterRules() {
  const { message } = App.useApp();
  const resource = useResource(listHunterQueries);
  const [editor, setEditor] = useState<HunterQuery | "new">();
  const [busy, setBusy] = useState<string>();
  const [balance, setBalance] = useState<HunterBalance>();
  const [error, setError] = useState<string>();
  const operate = async (key: string, action: () => Promise<unknown>) => {
    setBusy(key);
    setError(undefined);
    try {
      await action();
      void resource.reload();
    } catch (error) {
      setError(errorText(error));
    } finally {
      setBusy(undefined);
    }
  };
  const columns: TableProps<HunterQuery>["columns"] = [
    {
      title: "名称 / Hunter 语法",
      width: 430,
      render: (_, row) => (
        <div>
          <strong>{row.label || "未命名规则"}</strong>
          <code className="hunter-syntax">{row.syntax}</code>
          {row.last_error && (
            <small className="field-error">{row.last_error}</small>
          )}
        </div>
      ),
    },
    {
      title: "页数 × 每页",
      width: 120,
      align: "right",
      render: (_, row) => (
        <span className="numeric">
          {row.pages} × {row.page_size}
        </span>
      ),
    },
    {
      title: "最近命中 / total",
      width: 140,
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
      width: 150,
      render: (value: string) => (
        <span className="numeric secondary">
          {formatDate(value).slice(5, 16)}
        </span>
      ),
    },
    {
      title: "启用",
      width: 80,
      render: (_, row) => (
        <Switch
          checked={row.enabled}
          size="small"
          disabled={!!busy}
          aria-label={`启用规则 ${row.label}`}
          onChange={(enabled) =>
            void operate(row.id, () =>
              updateHunterQuery(row.id, { ...row, enabled }),
            )
          }
        />
      ),
    },
    {
      title: "操作",
      width: 190,
      render: (_, row) => (
        <Space size={2}>
          <Button
            size="small"
            type="text"
            icon={<EditOutlined />}
            aria-label="编辑语法"
            onClick={() => setEditor(row)}
          />
          <Popconfirm
            title="立即拉取此语法？"
            description="会消耗 Hunter 查询额度，使用国内代理池。"
            onConfirm={() =>
              operate(row.id, async () => {
                const result = await runHunterQuery(row.id);
                message.success(
                  result.message ||
                    `新增 ${result.added}，探测中 ${result.probing}`,
                );
              })
            }
          >
            <Button
              size="small"
              loading={busy === row.id || row.running}
              disabled={!!busy}
            >
              立即拉取
            </Button>
          </Popconfirm>
          <Popconfirm
            title="删除这条 Hunter 语法？"
            onConfirm={() => operate(row.id, () => deleteHunterQuery(row.id))}
          >
            <Button
              type="text"
              danger
              size="small"
              icon={<DeleteOutlined />}
              aria-label="删除语法"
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
          <h2 className="inline-heading">精准发现可用国内代理</h2>
          <p className="muted">
            与子域名源中心共用同一 Hunter Key，拉取后必须通过探测。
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
            免费剩余 <b>{number(balance.rest_free_point)}</b>
          </span>
          <span>
            每日免费 <b>{number(balance.day_free_point)}</b>
          </span>
          <span>
            权益剩余 <b>{number(balance.rest_equity_point)}</b>
          </span>
        </div>
      )}
      <p className="table-inline-note">
        余额仅在点击时查询。
        <a href="#subdomain-sources">前往 Hunter 密钥配置 →</a>
      </p>
      {error && <LoadError message={error} retry={() => setError(undefined)} />}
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
        scroll={{ x: 1100 }}
        pagination={{ defaultPageSize: 20 }}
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
                : editor
            }
            onFinish={(values: HunterQueryValues) =>
              void operate("save", async () => {
                if (editor === "new") await createHunterQuery(values);
                else await updateHunterQuery(editor.id, values);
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
