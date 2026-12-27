import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

const tMock = vi.hoisted(() => (key: string) => key);
const state = vi.hoisted(() => ({
  allTools: [
    {
      name: "tool-a",
      description: "demo",
      server: "srv",
      inputSchema: {},
      enabled: false,
      serverEnabled: false,
    },
  ],
  toolsLoading: false,
  toolSearch: "",
  installedServers: [{ name: "srv" }],
  loadAllTools: vi.fn(),
  toggleTool: vi.fn(),
  setToolSearch: vi.fn(),
  toolOperatingKey: null as string | null,
}));

vi.mock("../../../stores/mcpStore", () => ({
  useMCPStore: () => state,
}));
vi.mock("../../../stores/configStore", () => ({
  useConfigStore: () => ({ config: { theme: "light" } }),
}));
vi.mock("@/utils/handleError", () => ({ handleClientError: vi.fn() }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: tMock }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

import MCPToolsPanel from "../MCPToolsPanel";

describe("MCPToolsPanel 禁用服务器工具（Issue #259）", () => {
  it("所属服务器禁用时工具按钮 disabled 且不触发 toggleTool", () => {
    render(<MCPToolsPanel />);
    const button = screen.getByText("mcp.disabled");
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("title", "mcp.serverDisabledToolHint");
    fireEvent.click(button);
    expect(state.toggleTool).not.toHaveBeenCalled();
  });

  it("工具操作中禁用启停按钮", () => {
    const previousTools = state.allTools;
    state.allTools = [
      {
        ...previousTools[0]!,
        enabled: true,
        serverEnabled: true,
      },
    ];
    state.toolOperatingKey = "srv:tool-a";
    try {
      render(<MCPToolsPanel />);
      const button = screen
        .getByText("mcp.enabled")
        .closest("button") as HTMLButtonElement | null;
      expect(button?.disabled).toBe(true);
    } finally {
      state.toolOperatingKey = null;
      state.allTools = previousTools;
    }
  });
});
