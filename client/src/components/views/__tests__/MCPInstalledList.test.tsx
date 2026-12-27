import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

const tMock = vi.hoisted(() => (key: string) => key);
const addToast = vi.fn();
const state = vi.hoisted(() => ({
  installedServers: [
    {
      name: "srv",
      title: "Srv",
      installedFrom: "official",
      installedAt: 1,
      updatedAt: 1,
      version: "1.0.0",
      enabled: true,
      autoUpdate: false,
      config: { name: "srv", command: "noop", args: [], env: {} },
    },
  ],
  operatingId: null as string | null,
  batchOperating: false,
  selectedServerNames: new Set<string>(["srv"]),
  toggleServer: vi.fn(),
  promptUninstall: vi.fn(),
  loadInstalled: vi.fn(),
  openConfigModal: vi.fn(),
  toggleSelected: vi.fn(),
  toggleSelectAll: vi.fn(),
  clearSelection: vi.fn(),
  batchEnable: vi.fn(),
  batchDisable: vi.fn(),
  batchUninstall: vi.fn(),
}));

vi.mock("../../../stores/mcpStore", () => ({
  useMCPStore: () => state,
}));
vi.mock("../../../stores/toastStore", () => ({
  useToastStore: () => ({ addToast }),
}));
vi.mock("../../../stores/configStore", () => ({
  useConfigStore: () => ({ config: { theme: "light" } }),
}));
vi.mock("@/utils/handleError", () => ({ handleClientError: vi.fn() }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: tMock }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

import MCPInstalledList from "../MCPInstalledList";

beforeEach(() => {
  vi.clearAllMocks();
  state.batchUninstall.mockResolvedValue(true);
});

describe("MCPInstalledList 批量卸载确认（Issue #305）", () => {
  it("点击批量卸载先弹确认，确认后才执行", () => {
    render(<MCPInstalledList />);
    fireEvent.click(screen.getByText("mcp.batchUninstall"));
    expect(state.batchUninstall).not.toHaveBeenCalled();
    expect(screen.getByText("mcp.confirmBatchUninstallTitle")).toBeTruthy();

    const confirmButtons = screen.getAllByText("common.uninstall");
    fireEvent.click(confirmButtons[confirmButtons.length - 1]!);
    expect(state.batchUninstall).toHaveBeenCalledTimes(1);
  });

  it("取消确认不执行批量卸载", () => {
    render(<MCPInstalledList />);
    fireEvent.click(screen.getByText("mcp.batchUninstall"));
    fireEvent.click(screen.getByText("common.cancel"));
    expect(state.batchUninstall).not.toHaveBeenCalled();
    expect(screen.queryByText("mcp.confirmBatchUninstallTitle")).toBeNull();
  });

  it("操作中禁用行内启停与编辑按钮", () => {
    state.operatingId = "srv";
    try {
      render(<MCPInstalledList />);
      const toggle = screen
        .getByText("common.disable")
        .closest("button") as HTMLButtonElement | null;
      const edit = screen
        .getByText("common.edit")
        .closest("button") as HTMLButtonElement | null;
      expect(toggle?.disabled).toBe(true);
      expect(edit?.disabled).toBe(true);
    } finally {
      state.operatingId = null;
    }
  });

  it("批量操作中禁用行内编辑与卸载按钮", () => {
    state.batchOperating = true;
    try {
      render(<MCPInstalledList />);
      const edit = screen
        .getByText("common.edit")
        .closest("button") as HTMLButtonElement | null;
      const uninstall = screen
        .getAllByText("common.uninstall")[0]
        ?.closest("button") as HTMLButtonElement | null;
      expect(edit?.disabled).toBe(true);
      expect(uninstall?.disabled).toBe(true);
    } finally {
      state.batchOperating = false;
    }
  });
});
