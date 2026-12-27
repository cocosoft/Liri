import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

const tMock = vi.hoisted(() => (key: string) => key);
const toastMock = vi.hoisted(() => ({ addToast: vi.fn() }));
const storeState = vi.hoisted(() => ({
  searchResults: [],
  installedServers: [],
  isLoading: false,
  operatingId: null as string | null,
  error: null as string | null,
  filters: { search: "query", registry: "all", sourceRegistry: "" },
  selectedServerDetail: null,
  showDetail: false,
  confirmUninstallId: null,
  configModalTarget: null,
  showConfigModal: false,
  availableRegistries: [
    { id: "github", name: "GitHub", sourceRegistry: "github" },
  ],
  page: 1,
  pageSize: 10,
  verifyingServer: null as string | null,
  searchMarket: vi.fn(async () => {}),
  loadInstalled: vi.fn(async () => {}),
  loadRegistries: vi.fn(async () => {}),
  install: vi.fn(async () => true),
  uninstall: vi.fn(async () => true),
  toggleServer: vi.fn(async () => true),
  getServerDetail: vi.fn(async () => {}),
  setFilters: vi.fn(),
  closeDetail: vi.fn(),
  promptUninstall: vi.fn(),
  cancelUninstall: vi.fn(),
  openConfigModal: vi.fn(),
  closeConfigModal: vi.fn(),
  verifyServer: vi.fn(async () => {}),
  setSourceRegistry: vi.fn(),
  isInstalled: vi.fn(() => false),
  isEnabled: vi.fn(() => false),
  getStats: vi.fn(() => ({
    total: 0,
    enabled: 0,
    disabled: 0,
    connected: 0,
  })),
  setPage: vi.fn(),
  saveServerConfig: vi.fn(async () => true),
  clearError: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: tMock }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));
vi.mock("../../../stores/configStore", () => ({
  useConfigStore: () => ({ config: { theme: "light" } }),
}));
vi.mock("../../../stores/toastStore", () => ({
  useToastStore: () => toastMock,
}));
vi.mock("../../../stores/mcpStore", () => ({
  useMCPStore: () => storeState,
}));
vi.mock("../MCPStatsPanel", () => ({ default: () => null }));
vi.mock("../MCPInstalledList", () => ({ default: () => null }));
vi.mock("../MCPToolsPanel", () => ({ default: () => null }));
vi.mock("../MCPConfigModal", () => ({ default: () => null }));
vi.mock("../MCPMarketDetailModal", () => ({
  MCPMarketDetailModal: () => null,
}));

import MCPMarketPage from "../MCPMarketPage";

async function flush() {
  await act(async () => {
    await Promise.resolve();
  });
}

describe("MCPMarketPage 浏览按钮（Issue #622）", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    storeState.filters = {
      search: "query",
      registry: "all",
      sourceRegistry: "",
    };
    storeState.isLoading = false;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("搜索词非空时点击浏览清空搜索而不直接空词请求", async () => {
    render(<MCPMarketPage />);
    await flush();
    fireEvent.click(screen.getByText("mcp.browseMarket"));
    expect(storeState.setFilters).toHaveBeenCalledWith({ search: "" });
    expect(storeState.searchMarket).not.toHaveBeenCalledWith("", "all");
  });

  it("搜索词为空时点击浏览直接发起搜索", async () => {
    storeState.filters = { search: "", registry: "all", sourceRegistry: "" };
    render(<MCPMarketPage />);
    await flush();
    storeState.searchMarket.mockClear();
    fireEvent.click(screen.getByText("mcp.browseMarket"));
    expect(storeState.searchMarket).toHaveBeenCalledWith("", "all");
  });
});
