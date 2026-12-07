import { useState } from "react";
import { Tabs } from "antd";
import { HealthBar, PageHeading } from "../components/ui";
import { ProxyNodes } from "../components/ProxyNodes";
import { ProxyChannels } from "../components/ProxyChannels";
import { HunterRules } from "../components/HunterRules";
import { ProxyPolicy } from "../components/ProxyPolicy";
import type { ProxyHealth } from "../types";

export default function ProxySettingsPage({
  health,
  onHealthChange,
}: {
  health?: ProxyHealth;
  onHealthChange: () => void;
}) {
  const [tab, setTab] = useState("nodes");
  return (
    <div className="page proxies-page">
      <PageHeading
        eyebrow="NETWORK INFRASTRUCTURE"
        title="代理池与采集"
        description="汇聚多渠道入口，以真实探活和能力分池支撑每一次查询。"
      />
      <section className="panel proxy-health-panel">
        <HealthBar health={health} compact />
      </section>
      <section className="panel proxy-workspace">
        <Tabs
          activeKey={tab}
          onChange={setTab}
          items={[
            { key: "nodes", label: "代理节点池" },
            { key: "channels", label: "免费公开多渠道" },
            { key: "hunter", label: "Hunter 精准语法" },
            { key: "policy", label: "调度与探活策略" },
          ]}
        />
        {tab === "nodes" ? (
          <ProxyNodes onHealthChange={onHealthChange} />
        ) : tab === "channels" ? (
          <ProxyChannels onHealthChange={onHealthChange} />
        ) : tab === "hunter" ? (
          <HunterRules />
        ) : (
          <ProxyPolicy />
        )}
      </section>
    </div>
  );
}
