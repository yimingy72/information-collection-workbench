import { Component, lazy, Suspense, useEffect, useState } from "react";
import type { ErrorInfo, ReactNode } from "react";
import { App as AntdApp, Button, ConfigProvider, Skeleton } from "antd";
import { ArrowLeftOutlined, ReloadOutlined } from "@ant-design/icons";
import zhCN from "antd/locale/zh_CN";
import { getOverview } from "./api";
import { AppShell } from "./components/AppShell";
import { NewScanDrawer, type ScanSeed } from "./components/NewScanDrawer";
import { PageHeading, Panel, safeStorage } from "./components/ui";
import { useResource } from "./hooks/useResource";
import { OverviewPage } from "./pages/OverviewPage";
import { workbenchTheme } from "./theme";
import "./styles.css";

const TasksPage = lazy(() => import("./pages/TasksPage"));
const TaskDetailPage = lazy(() => import("./pages/TaskDetailPage"));
const SourcesPage = lazy(() => import("./pages/SubdomainSourcesPage"));
const ProxiesPage = lazy(() => import("./pages/ProxySettingsPage"));
const SettingsPage = lazy(() => import("./pages/SettingsPage"));

const KNOWN_PAGES = new Set([
  "overview",
  "tasks",
  "subdomain-sources",
  "proxies",
  "settings",
]);

/** Pure hash parser so unknown routes can render an explicit 404 page. */
export function resolveRoute(rawHash: string): string {
  const path = rawHash.replace(/^#\/?/, "") || "overview";
  const [bare] = path.split("?");
  if (["dashboard", "history"].includes(bare)) return "tasks";
  if (bare === "proxy-settings" || bare.startsWith("proxy-settings/"))
    return path.replace(/^proxy-settings/, "proxies");
  if (path.startsWith("results/")) return `tasks/collection/${path.slice(8)}`;
  if (path.startsWith("collection/"))
    return `tasks/collection/${path.slice(11)}`;
  if (path.startsWith("subdomains/"))
    return `tasks/subdomain/${path.slice(11)}`;
  // Legacy entries that open the new-scan drawer and then move to a list.
  if (bare === "collection" || bare === "subdomains") return bare;
  if (KNOWN_PAGES.has(bare)) return path;
  if (/^tasks\/(collection|subdomain)\/[^/?]+/.test(bare)) return path;
  return "not-found";
}

const parseHash = () => resolveRoute(location.hash);

const pageTitle = (route: string) => {
  if (/^tasks\/(collection|subdomain)\//.test(route)) return "扫描详情";
  const page = route.split("?")[0];
  if (page === "not-found") return "页面不存在";
  if (page === "overview") return "总览工作台";
  if (page === "subdomain-sources") return "子域名源与密钥";
  if (page === "proxies") return "代理池";
  if (page === "settings") return "系统设置";
  return "扫描任务";
};

function NotFoundPage({ onNavigate }: { onNavigate: (path: string) => void }) {
  return (
    <div className="page not-found-page">
      <PageHeading
        eyebrow="ROUTE NOT FOUND"
        title="页面不存在"
        description="地址可能已经变更，或这个入口从未存在。当前页面没有加载任何统计内容。"
      />
      <Panel className="not-found-panel">
        <div className="not-found-body">
          <span className="not-found-code">404</span>
          <div>
            <strong>没有找到与当前地址匹配的页面</strong>
            <p>请检查链接，或返回总览工作台重新开始。</p>
          </div>
          <Button
            type="primary"
            icon={<ArrowLeftOutlined />}
            onClick={() => onNavigate("overview")}
          >
            返回总览
          </Button>
        </div>
      </Panel>
    </div>
  );
}

class PageErrorBoundary extends Component<
  { children: ReactNode; resetKey: string; onHome: () => void },
  { error?: Error }
> {
  state: { error?: Error } = {};

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("页面渲染失败", error, info.componentStack);
  }

  componentDidUpdate(previous: { resetKey: string }) {
    if (previous.resetKey !== this.props.resetKey && this.state.error)
      this.setState({ error: undefined });
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="page">
        <div className="load-error page-crash" role="alert">
          <div>
            <strong>页面渲染出错</strong>
            <p>
              {this.state.error.message ||
                "某个组件未能完成渲染。可以重试当前页，或返回总览继续其它工作。"}
            </p>
          </div>
          <div className="page-crash-actions">
            <Button
              icon={<ReloadOutlined />}
              onClick={() => this.setState({ error: undefined })}
            >
              重试当前页
            </Button>
            <Button
              type="primary"
              onClick={() => {
                this.setState({ error: undefined });
                this.props.onHome();
              }}
            >
              返回总览
            </Button>
          </div>
        </div>
      </div>
    );
  }
}

function Workbench({
  dark,
  setDark,
  density,
  setDensity,
}: {
  dark: boolean;
  setDark: (value: boolean) => void;
  density: "standard" | "compact";
  setDensity: (value: "standard" | "compact") => void;
}) {
  const [route, setRoute] = useState(parseHash);
  const [seed, setSeed] = useState<ScanSeed>();
  const overview = useResource(getOverview);
  const navigate = (next: string) => {
    location.hash = next;
  };
  const newScan = (next: ScanSeed = { kind: "collection" }) => setSeed(next);
  useEffect(() => {
    const hashChange = () => setRoute(parseHash());
    addEventListener("hashchange", hashChange);
    const refresh = setInterval(() => {
      if (!document.hidden) void overview.reload({ silent: true });
    }, 15000);
    return () => {
      removeEventListener("hashchange", hashChange);
      clearInterval(refresh);
    };
  }, [overview.reload]);
  useEffect(() => {
    if (route === "collection" || route === "subdomains") {
      newScan({ kind: route === "collection" ? "collection" : "subdomain" });
      navigate(
        `tasks?kind=${route === "collection" ? "collection" : "subdomain"}`,
      );
    }
  }, [route]);

  const detail = route.match(/^tasks\/(collection|subdomain)\/([^?]+)/);
  const page = route.split("?")[0];
  const title = pageTitle(route);
  let content = (
    <OverviewPage
      resource={overview}
      onNavigate={navigate}
      onNewScan={newScan}
    />
  );
  if (detail)
    content = (
      <TaskDetailPage
        key={`${detail[1]}/${detail[2]}`}
        kind={detail[1] as "collection" | "subdomain"}
        id={detail[2]}
        onNavigate={navigate}
        onNewScan={newScan}
      />
    );
  else if (page === "tasks")
    content = <TasksPage route={route} onNavigate={navigate} />;
  else if (page === "subdomain-sources") content = <SourcesPage />;
  else if (page === "proxies")
    content = (
      <ProxiesPage
        route={route}
        health={overview.data?.proxies}
        onHealthChange={() => void overview.reload({ silent: true })}
      />
    );
  else if (page === "settings")
    content = (
      <SettingsPage
        dark={dark}
        setDark={setDark}
        density={density}
        setDensity={setDensity}
        overview={overview.data}
        onNavigate={navigate}
      />
    );
  else if (page === "not-found") content = <NotFoundPage onNavigate={navigate} />;
  return (
    <AppShell
      page={route}
      title={title}
      dark={dark}
      overview={overview.data}
      onNavigate={navigate}
      onDarkChange={setDark}
      onNewScan={() => newScan()}
    >
      <PageErrorBoundary resetKey={route} onHome={() => navigate("overview")}>
        <Suspense fallback={<Skeleton active paragraph={{ rows: 10 }} />}>
          {content}
        </Suspense>
      </PageErrorBoundary>
      <NewScanDrawer
        seed={seed}
        onClose={() => setSeed(undefined)}
        onCreated={(kind, id) => {
          setSeed(undefined);
          navigate(`tasks/${kind}/${id}`);
          void overview.reload({ silent: true });
        }}
        onNavigate={navigate}
      />
    </AppShell>
  );
}

export default function App() {
  const [dark, setDark] = useState(() => {
    const saved = safeStorage.get("theme");
    if (saved) return saved === "dark";
    return document.documentElement.dataset.theme === "dark";
  });
  const [density, setDensity] = useState<"standard" | "compact">(
    safeStorage.get("density") === "compact" ? "compact" : "standard",
  );
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    document.documentElement.style.colorScheme = dark ? "dark" : "light";
    safeStorage.set("theme", dark ? "dark" : "light");
  }, [dark]);
  useEffect(() => {
    document.documentElement.dataset.density = density;
    safeStorage.set("density", density);
  }, [density]);
  return (
    <ConfigProvider
      locale={zhCN}
      theme={workbenchTheme(dark)}
      componentSize={density === "compact" ? "small" : "middle"}
      button={{ autoInsertSpace: false }}
    >
      <AntdApp>
        <Workbench
          dark={dark}
          setDark={setDark}
          density={density}
          setDensity={setDensity}
        />
      </AntdApp>
    </ConfigProvider>
  );
}
