import type { ReactNode } from "react";
import { useState } from "react";
import {
  ApiOutlined,
  ApartmentOutlined,
  AppstoreOutlined,
  ArrowUpOutlined,
  DatabaseOutlined,
  MenuFoldOutlined,
  MenuOutlined,
  MenuUnfoldOutlined,
  MoonOutlined,
  PlusOutlined,
  SettingOutlined,
  SunOutlined,
  UnorderedListOutlined,
} from "@ant-design/icons";
import { Breadcrumb, Button, Drawer, Grid, Layout, Menu, Tooltip } from "antd";
import { Pill } from "./ui";
import type { Overview } from "../types";

export function AppShell({
  page,
  title,
  dark,
  overview,
  children,
  onNavigate,
  onDarkChange,
  onNewScan,
}: {
  page: string;
  title: string;
  dark: boolean;
  overview?: Overview;
  children: ReactNode;
  onNavigate: (page: string) => void;
  onDarkChange: (dark: boolean) => void;
  onNewScan: () => void;
}) {
  const screens = Grid.useBreakpoint();
  const mobile = !screens.lg;
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const selected =
    page.split("?")[0] === "not-found"
      ? ""
      : page.startsWith("tasks")
        ? "tasks"
        : page.split("?")[0];
  const items = [
    {
      type: "group" as const,
      label: "情报作业",
      children: [
        { key: "overview", icon: <AppstoreOutlined />, label: "总览工作台" },
        { key: "tasks", icon: <UnorderedListOutlined />, label: "扫描任务" },
      ],
    },
    {
      type: "group" as const,
      label: "源与基础设施",
      children: [
        {
          key: "subdomain-sources",
          icon: <ApiOutlined />,
          label: "子域名源与密钥",
        },
        { key: "proxies", icon: <DatabaseOutlined />, label: "代理池" },
        { key: "settings", icon: <SettingOutlined />, label: "系统设置" },
      ],
    },
  ];
  const menu = (
    <Menu
      mode="inline"
      selectedKeys={[selected]}
      items={items}
      onClick={({ key }) => {
        onNavigate(key);
        setMobileOpen(false);
      }}
    />
  );
  return (
    <Layout className="app-shell">
      {!mobile && (
        <Layout.Sider
          width={232}
          collapsedWidth={72}
          collapsed={collapsed}
          theme="light"
          className="app-sidebar"
        >
          <div className="brand">
            <span className="brand-mark">
              <ApartmentOutlined />
            </span>
            {!collapsed && (
              <div>
                <strong>情报工作台</strong>
                <small>INFORMATION WORKBENCH</small>
              </div>
            )}
          </div>
          {menu}
          <div className="sidebar-footer">
            {!collapsed && (
              <>
                <Pill tone="success">工作空间已就绪</Pill>
                <p>业务 HTTP 走代理池（Hunter 出口按服务端配置）</p>
              </>
            )}
            <Button
              type="text"
              block
              icon={collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
              aria-label={collapsed ? "展开导航" : "收起导航"}
              onClick={() => setCollapsed(!collapsed)}
            >
              {!collapsed && "收起侧栏"}
            </Button>
          </div>
        </Layout.Sider>
      )}
      <Layout className="app-body">
        <Layout.Header className="app-header">
          <div className="header-leading">
            {mobile && (
              <Button
                type="text"
                icon={<MenuOutlined />}
                aria-label="打开导航"
                onClick={() => setMobileOpen(true)}
              />
            )}
            <Breadcrumb
              items={
                mobile
                  ? [{ title }]
                  : [
                      { title: <span className="muted">工作空间</span> },
                      { title },
                    ]
              }
            />
          </div>
          <div className="header-actions">
            <button
              className="header-health"
              onClick={() => onNavigate("proxies")}
            >
              <Pill tone={overview?.proxies.ready ? "success" : "neutral"}>
                代理{" "}
                {overview
                  ? `${overview.proxies.ready}/${overview.proxies.total}`
                  : "—"}
              </Pill>
            </button>
            <button
              className="header-running"
              onClick={() => onNavigate("tasks?status=running")}
            >
              <Pill tone="info" pulse={!!overview?.runs.running}>
                运行中 {overview?.runs.running ?? "—"}
              </Pill>
            </button>
            <span className="header-divider" />
            <Tooltip title={dark ? "切换浅色模式" : "切换深色模式"}>
              <Button
                type="text"
                icon={dark ? <SunOutlined /> : <MoonOutlined />}
                aria-label={dark ? "切换浅色模式" : "切换深色模式"}
                onClick={() => onDarkChange(!dark)}
              />
            </Tooltip>
            <Button type="primary" icon={<PlusOutlined />} onClick={onNewScan}>
              新建扫描
            </Button>
          </div>
        </Layout.Header>
        <Layout.Content className="app-main">{children}</Layout.Content>
        <footer className="app-footer">
          <span>情报工作台 · 授权范围内，完整性优先</span>
          <a href="#overview">
            <ArrowUpOutlined /> 返回总览
          </a>
        </footer>
      </Layout>
      <Drawer
        title="情报工作台"
        placement="left"
        open={mobileOpen}
        onClose={() => setMobileOpen(false)}
        size={232}
        styles={{ body: { padding: 0 } }}
      >
        {menu}
      </Drawer>
    </Layout>
  );
}
