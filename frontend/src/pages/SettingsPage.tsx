import { Button, Segmented } from "antd";
import {
  ApiOutlined,
  ArrowRightOutlined,
  DatabaseOutlined,
  MoonOutlined,
  SunOutlined,
} from "@ant-design/icons";
import { api } from "../api";
import { LoadError, PageHeading, Panel, Pill, number } from "../components/ui";
import { useResource } from "../hooks/useResource";
import type { Overview } from "../types";

export default function SettingsPage({
  dark,
  setDark,
  density,
  setDensity,
  overview,
  onNavigate,
}: {
  dark: boolean;
  setDark: (value: boolean) => void;
  density: "standard" | "compact";
  setDensity: (value: "standard" | "compact") => void;
  overview?: Overview;
  onNavigate: (path: string) => void;
}) {
  const health = useResource(() => api<{ status: string }>("/api/health"));
  return (
    <div className="page settings-page">
      <PageHeading
        eyebrow="WORKSPACE PREFERENCES"
        title="系统设置"
        description="让工作台适应你的工作习惯。偏好仅保存在当前浏览器。"
      />
      <Panel title="外观与阅读">
        <div className="preference-row">
          <div>
            <strong>界面主题</strong>
            <p>柔和建筑灰白，或黑曜石护眼深色</p>
          </div>
          <Segmented
            value={dark}
            options={[
              {
                label: (
                  <>
                    <SunOutlined /> 浅色
                  </>
                ),
                value: false,
              },
              {
                label: (
                  <>
                    <MoonOutlined /> 深色
                  </>
                ),
                value: true,
              },
            ]}
            onChange={(value) => setDark(value as boolean)}
          />
        </div>
        <div className="preference-row">
          <div>
            <strong>默认表格密度</strong>
            <p>在信息密度与阅读留白之间自由切换</p>
          </div>
          <Segmented
            value={density}
            options={[
              { label: "标准", value: "standard" },
              { label: "紧凑", value: "compact" },
            ]}
            onChange={(value) => setDensity(value as typeof density)}
          />
        </div>
      </Panel>
      <Panel title="配置快捷入口">
        <div className="settings-shortcuts">
          <button onClick={() => onNavigate("subdomain-sources")}>
            <ApiOutlined />
            <span>
              <strong>子域名源与密钥</strong>
              <small>逐源凭证、代理策略与能力检测</small>
            </span>
            <ArrowRightOutlined />
          </button>
          <button onClick={() => onNavigate("proxies")}>
            <DatabaseOutlined />
            <span>
              <strong>代理池</strong>
              <small>节点、授权清单、来源与调度设置</small>
            </span>
            <ArrowRightOutlined />
          </button>
        </div>
      </Panel>
      <Panel title="运行健康摘要" extra={<Pill>只读</Pill>}>
        {health.error && (
          <LoadError
            message={health.error}
            retry={() => void health.reload()}
          />
        )}
        <div className="system-health-grid">
          <div>
            <span>API / 数据库</span>
            <Pill tone={health.data?.status === "ok" ? "success" : "neutral"}>
              {health.data?.status === "ok" ? "运行正常" : "尚未确认"}
            </Pill>
          </div>
          <div>
            <span>可用代理入口</span>
            <strong className="numeric">
              {number(overview?.proxies.ready)}
            </strong>
          </div>
          <div>
            <span>HTTP 网络策略</span>
            <strong>业务 HTTP 走代理池</strong>
            <small className="muted">Hunter 出口按服务端配置</small>
          </div>
          <div>
            <span>DNS 验证</span>
            <strong>系统解析器</strong>
          </div>
        </div>
        <div className="directory-footnote">
          部署参数与进程管理遵循运维流程；网页不提供重启、部署或共享额度重置。
        </div>
      </Panel>
    </div>
  );
}
