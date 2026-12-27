import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

const tMock = vi.hoisted(() => (key: string) => key);
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: tMock }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

import { PluginPendingSection } from "../PluginPendingSection";

describe("PluginPendingSection（Issue #407）", () => {
  it("渲染挂起插件信息并使用 i18n 徽标与文案", () => {
    const onRefresh = vi.fn();
    render(
      <PluginPendingSection
        isDark={false}
        onRefresh={onRefresh}
        plugins={[
          {
            pluginId: "p1",
            pluginName: "Plugin One",
            missing: ["svc-a", "svc-b"],
            createdAt: 1,
            timedOut: true,
            state: "pending",
          },
        ]}
      />,
    );
    expect(screen.getByText("Plugin One")).toBeTruthy();
    expect(screen.getByText("svc-a, svc-b")).toBeTruthy();
    expect(screen.getByText("pluginMarket.pendingBadge")).toBeTruthy();
    expect(screen.getByText("pluginMarket.pendingWaitRegister")).toBeTruthy();
    expect(screen.getByText("pluginMarket.pendingTimeoutHint")).toBeTruthy();

    fireEvent.click(screen.getByText("common.refresh"));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });
});
