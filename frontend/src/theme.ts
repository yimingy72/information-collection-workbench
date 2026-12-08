import { theme, type ThemeConfig } from "antd";

export function workbenchTheme(dark: boolean): ThemeConfig {
  return {
    algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm,
    token: {
      colorPrimary: "#0F766E",
      colorInfo: "#0D9488",
      colorPrimaryHover: dark ? "#115E59" : "#0B625C",
      colorPrimaryActive: "#115E59",
      colorTextLightSolid: "#FFFFFF",
      colorLink: dark ? "#2DD4BF" : "#0B6A62",
      colorSuccess: "#047857",
      colorWarning: "#B45309",
      colorError: "#B91C1C",
      colorBgLayout: dark ? "#0B0F14" : "#F7F8FA",
      colorBgContainer: dark ? "#131A22" : "#FFFFFF",
      colorBgElevated: dark ? "#131A22" : "#FFFFFF",
      colorText: dark ? "#F1F5F9" : "#0F172A",
      colorTextSecondary: dark ? "#94A3B8" : "#475569",
      colorTextTertiary: dark ? "#9AA9BC" : "#56657A",
      colorTextPlaceholder: dark ? "#94A3B8" : "#5B6B7F",
      colorBorder: dark ? "#223040" : "#E5E7EB",
      colorBorderSecondary: dark ? "#223040" : "#EAECEF",
      colorFillAlter: dark ? "#1A2430" : "#F7F8FA",
      borderRadius: 6,
      controlHeight: 36,
      fontSize: 14,
      fontFamily:
        '-apple-system, BlinkMacSystemFont, "Inter", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
    },
    components: {
      Button: {
        primaryColor: "#FFFFFF",
        colorPrimary: "#0F766E",
        colorPrimaryHover: dark ? "#115E59" : "#0B625C",
        colorPrimaryActive: "#115E59",
        primaryShadow: "none",
        fontWeight: 500,
        ...(dark ? { colorError: "#FCA5A5", colorErrorHover: "#FCA5A5" } : {}),
      },
      Layout: {
        siderBg: dark ? "#0E131A" : "#FBFBFC",
        headerBg: dark ? "#0E131A" : "#FBFBFC",
        bodyBg: dark ? "#0B0F14" : "#F7F8FA",
        headerHeight: 56,
      },
      Menu: {
        itemBg: "transparent",
        itemHeight: 42,
        itemMarginInline: 12,
        itemBorderRadius: 6,
        itemSelectedBg: dark ? "#14302E" : "#EAF5F3",
        itemSelectedColor: dark ? "#2DD4BF" : "#0F766E",
        itemHoverBg: dark ? "#1A2430" : "#F1F5F9",
        activeBarWidth: 2,
        groupTitleFontSize: 11,
      },
      Table: {
        headerBg: dark ? "#1A2430" : "#F7F8FA",
        headerColor: dark ? "#94A3B8" : "#475569",
        headerSplitColor: "transparent",
        rowHoverBg: dark ? "#1A2430" : "#F4F8F7",
        // Ant Design's default selected background is a muddy grey-green in
        // light mode (#A8B5B2), which drops teal links to ~2.6:1 contrast.
        // Pin both themes so selected rows stay legible and on-brand.
        rowSelectedBg: dark ? "#13312F" : "#EAF5F3",
        rowSelectedHoverBg: dark ? "#183C39" : "#DFF0ED",
        cellPaddingBlock: 10,
        cellPaddingBlockSM: 7,
        cellPaddingInline: 16,
        borderColor: dark ? "#223040" : "#EAECEF",
      },
      Tabs: { horizontalItemGutter: 28, titleFontSize: 13 },
      Drawer: { footerPaddingBlock: 16, footerPaddingInline: 24 },
      Modal: { titleFontSize: 16 },
      Statistic: { contentFontSize: 28, titleFontSize: 12 },
    },
  };
}
