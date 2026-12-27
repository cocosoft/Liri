import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

const tMock = vi.hoisted(() => (key: string) => key);
const toastMock = vi.hoisted(() => ({ addToast: vi.fn() }));
const storeState = vi.hoisted(() => ({
  searchResults: [],
  total: 0,
  installedPlugins: [
    {
      id: "p1",
      name: "Plugin P",
      description: "demo",
      version: "1.0.0",
      author: "tester",
      enabled: true,
      path: "",
    },
  ],
  pendingPlugins: [],
  isLoading: false,
  operatingId: null as string | null,
  error: null as string | null,
  selectedPlugin: null,
  showDetail: false,
  confirmUninstallId: null,
  query: "",
  page: 1,
  pageSize: 20,
  capabilityStates: {},
  capabilityErrors: {},
  capabilityLoadingId: null,
  configStates: {},
  configErrors: {},
  configLoadingId: null,
  configSavingId: null,
  selectedPluginVersions: [],
  searchMarket: vi.fn(async () => {}),
  loadInstalled: vi.fn(async () => {}),
  loadPending: vi.fn(async () => {}),
  install: vi.fn(async () => ({ loaded: true })),
  uninstall: vi.fn(async () => {}),
  getPluginDetail: vi.fn(async () => {}),
  loadCapabilities: vi.fn(async () => {}),
  saveCapabilities: vi.fn(async () => true),
  loadConfig: vi.fn(async () => {}),
  saveConfig: vi.fn(async () => true),
  setQuery: vi.fn(),
  clearError: vi.fn(),
  closeDetail: vi.fn(),
  promptUninstall: vi.fn(),
  cancelUninstall: vi.fn(),
  setPage: vi.fn(async () => {}),
  isInstalled: vi.fn(() => false),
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
vi.mock("../../../stores/pluginStore", () => ({
  usePluginStore: () => storeState,
}));

import PluginMarketPage from "../PluginMarketPage";

async function flush() {
  await act(async () => {
    await Promise.resolve();
  });
}

describe("PluginMarketPage 已安装卡片（Issue #598）", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    storeState.operatingId = null;
    storeState.installedPlugins = [
      {
        id: "p1",
        name: "Plugin P",
        description: "demo",
        version: "1.0.0",
        author: "tester",
        enabled: true,
        path: "",
      },
    ];
    storeState.searchResults = [];
    storeState.capabilityStates = {};
    storeState.capabilityErrors = {};
    storeState.configStates = {};
    storeState.configErrors = {};
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("操作中禁用已安装卡片卸载按钮", async () => {
    storeState.operatingId = "p1";
    render(<PluginMarketPage />);
    await flush();
    const button = screen
      .getByText("pluginMarket.uninstall")
      .closest("button") as HTMLButtonElement | null;
    const capability = screen
      .getByText("pluginMarket.capabilities")
      .closest("button") as HTMLButtonElement | null;
    const config = screen
      .getByText("pluginMarket.config")
      .closest("button") as HTMLButtonElement | null;
    expect(button?.disabled).toBe(true);
    expect(capability?.disabled).toBe(true);
    expect(config?.disabled).toBe(true);
  });

  it("非操作中点击卸载按钮触发确认", async () => {
    render(<PluginMarketPage />);
    await flush();
    fireEvent.click(screen.getByText("pluginMarket.uninstall"));
    expect(storeState.promptUninstall).toHaveBeenCalledWith("p1");
  });

  it("操作进行中禁用其它插件操作按钮", async () => {
    storeState.installedPlugins = [
      {
        id: "p1",
        name: "Plugin P1",
        description: "demo",
        version: "1.0.0",
        author: "tester",
        enabled: true,
        path: "",
      },
      {
        id: "p2",
        name: "Plugin P2",
        description: "demo2",
        version: "1.0.0",
        author: "tester",
        enabled: true,
        path: "",
      },
    ];
    storeState.searchResults = [
      {
        id: "p2",
        name: "Plugin P2",
        description: "demo2",
        version: "1.0.0",
        author: "tester",
        tags: [],
        downloads: 0,
        rating: 0,
        updatedAt: "2026-01-01",
      },
    ];
    storeState.operatingId = "p1";
    render(<PluginMarketPage />);
    await flush();

    const uninstallButtons = screen
      .getAllByText("pluginMarket.uninstall")
      .map((el) => el.closest("button") as HTMLButtonElement | null);
    expect(uninstallButtons.length).toBeGreaterThanOrEqual(2);
    expect(uninstallButtons.every((b) => b?.disabled)).toBe(true);

    const installButtons = screen
      .getAllByText("pluginMarket.install")
      .map((el) => el.closest("button") as HTMLButtonElement | null);
    expect(installButtons.length).toBeGreaterThanOrEqual(1);
    expect(installButtons.every((b) => b?.disabled)).toBe(true);
  });

  it("能力/配置加载失败显示错误并可点击重试", async () => {
    storeState.capabilityStates = {};
    storeState.capabilityErrors = { p1: "cap boom" };
    storeState.configStates = {};
    storeState.configErrors = { p1: "cfg boom" };
    render(<PluginMarketPage />);
    await flush();

    fireEvent.click(screen.getByText("pluginMarket.capabilities"));
    const capError = screen.getByText("pluginMarket.capabilitiesLoadFailed");
    expect(capError).toBeTruthy();
    fireEvent.click(capError.parentElement!.querySelector("button")!);
    expect(storeState.loadCapabilities).toHaveBeenCalledWith("p1");

    fireEvent.click(screen.getByText("pluginMarket.config"));
    const cfgError = screen.getByText("pluginMarket.configLoadFailed");
    expect(cfgError).toBeTruthy();
    expect(screen.queryByText("pluginMarket.noConfigItems")).toBeNull();
    fireEvent.click(cfgError.parentElement!.querySelector("button")!);
    expect(storeState.loadConfig).toHaveBeenCalledWith("p1");
  });
});
