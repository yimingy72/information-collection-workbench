import { lazy, Suspense, useEffect, useState } from "react";
import { App as AntdApp, ConfigProvider, Skeleton } from "antd";
import zhCN from "antd/locale/zh_CN";
import { getOverview } from "./api";
import { AppShell } from "./components/AppShell";
import { NewScanDrawer, type ScanSeed } from "./components/NewScanDrawer";
import { useResource } from "./hooks/useResource";
import { OverviewPage } from "./pages/OverviewPage";
import { workbenchTheme } from "./theme";
import "./styles.css";

const TasksPage = lazy(() => import("./pages/TasksPage"));
const TaskDetailPage = lazy(() => import("./pages/TaskDetailPage"));
const SourcesPage = lazy(() => import("./pages/SubdomainSourcesPage"));
const ProxiesPage = lazy(() => import("./pages/ProxySettingsPage"));
const SettingsPage = lazy(() => import("./pages/SettingsPage"));

function parseHash() {
  const path = location.hash.replace(/^#\/?/, "") || "overview";
  if (["dashboard", "history"].includes(path)) return "tasks";
  if (path === "proxy-settings" || path.startsWith("proxy-settings?"))
    return path.replace(/^proxy-settings/, "proxies");
  if (path.startsWith("results/")) return `tasks/collection/${path.slice(8)}`;
  if (path.startsWith("collection/"))
    return `tasks/collection/${path.slice(11)}`;
  if (path.startsWith("subdomains/"))
    return `tasks/subdomain/${path.slice(11)}`;
  return path;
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
      if (!document.hidden) void overview.reload();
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
  const title = detail
    ? "扫描详情"
    : page === "overview"
      ? "总览工作台"
      : page === "subdomain-sources"
        ? "子域名源与密钥"
        : page === "proxies"
          ? "代理池"
          : page === "settings"
            ? "系统设置"
            : "扫描任务";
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
        onHealthChange={() => void overview.reload()}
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
      <Suspense fallback={<Skeleton active paragraph={{ rows: 10 }} />}>
        {content}
      </Suspense>
      <NewScanDrawer
        seed={seed}
        onClose={() => setSeed(undefined)}
        onCreated={(kind, id) => {
          setSeed(undefined);
          navigate(`tasks/${kind}/${id}`);
          void overview.reload();
        }}
        onNavigate={navigate}
      />
    </AppShell>
  );
}

export default function App() {
  const [dark, setDark] = useState(localStorage.getItem("theme") === "dark");
  const [density, setDensity] = useState<"standard" | "compact">(
    localStorage.getItem("density") === "compact" ? "compact" : "standard",
  );
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    document.documentElement.style.colorScheme = dark ? "dark" : "light";
    localStorage.setItem("theme", dark ? "dark" : "light");
  }, [dark]);
  useEffect(() => {
    document.documentElement.dataset.density = density;
    localStorage.setItem("density", density);
  }, [density]);
  return (
    <ConfigProvider
      locale={zhCN}
      theme={workbenchTheme(dark)}
      componentSize={density === "compact" ? "small" : "middle"}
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
