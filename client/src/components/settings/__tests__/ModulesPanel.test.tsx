import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import i18n from "../../../i18n";
import { BUILTIN_MODULES } from "@/config/builtinModules";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      String(i18n.t(key, opts as never)),
    i18n: { changeLanguage: () => Promise.resolve(), language: "zh" },
  }),
  Trans: ({ children }: { children: React.ReactNode }) => children,
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

import { useRootStore } from "@/stores/root-store";
import ModulesPanel from "../ModulesPanel";

function resetModules() {
  useRootStore.setState({
    modules: BUILTIN_MODULES.map((m) => ({ ...m })),
    pinnedModuleIds: BUILTIN_MODULES.filter((m) => m.pinned).map((m) => m.id),
    backendDisabledModuleIds: [],
  });
}

beforeEach(() => {
  resetModules();
});

afterEach(() => {
  resetModules();
});

describe("ModulesPanel", () => {
  it("渲染已固定/其他模块，并由开关调用 toggleModule", () => {
    render(<ModulesPanel isDark={false} />);
    expect(screen.getByTestId("module-row-chat")).toBeTruthy();
    expect(screen.getByTestId("module-row-media")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "切换模块 对话 启用状态" }),
    );
    expect(
      useRootStore.getState().modules.find((m) => m.id === "chat")?.enabled,
    ).toBe(false);
  });

  it("固定/取消固定与固定顺序调整调用 pinModule/unpinModule/reorderPinned", () => {
    render(<ModulesPanel isDark={false} />);
    fireEvent.click(screen.getByRole("button", { name: "固定 媒体" }));
    expect(useRootStore.getState().pinnedModuleIds).toEqual(["media", "chat"]);

    fireEvent.click(screen.getByRole("button", { name: "下移 媒体" }));
    expect(useRootStore.getState().pinnedModuleIds).toEqual(["chat", "media"]);

    fireEvent.click(screen.getByRole("button", { name: "取消固定 媒体" }));
    expect(useRootStore.getState().pinnedModuleIds).toEqual(["chat"]);
    expect(useRootStore.getState().modules.find((m) => m.id === "media")?.pinned).toBe(false);
  });

  it("后端禁用的模块明确标注且开关不可用", () => {
    useRootStore.getState().applyBackendModuleEnablement(["doc"]);
    render(<ModulesPanel isDark={false} />);
    expect(screen.getByText("后端已禁用")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "切换模块 办公 启用状态" }),
    ).toBeDisabled();
  });
});
