import { beforeEach, describe, expect, it, vi } from "vitest";

const pluginServiceMock = vi.hoisted(() => ({
  search: vi.fn(),
  getInstalledPlugins: vi.fn(),
  install: vi.fn(),
  uninstall: vi.fn(),
}));

const mcpServiceMock = vi.hoisted(() => ({
  install: vi.fn(),
  uninstall: vi.fn(),
  toggleServer: vi.fn(),
  getInstalledServers: vi.fn(),
}));

vi.mock("../../services/pluginMarketplaceService", () => ({
  pluginMarketplaceService: pluginServiceMock,
}));

vi.mock("../../services/mcpMarketplaceService", () => ({
  mcpMarketplaceService: mcpServiceMock,
}));

vi.mock("@/utils/handleError", () => ({
  handleClientError: vi.fn(),
}));

import { usePluginStore } from "../pluginStore";
import { useMCPStore } from "../mcpStore";

describe("插件市场 store 失败反馈", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    usePluginStore.setState({
      error: null,
      operatingId: null,
      query: "",
      installedPlugins: [],
    });
    pluginServiceMock.search.mockResolvedValue({
      plugins: [],
      total: 0,
      page: 1,
      pageSize: 20,
      hasMore: false,
    });
    pluginServiceMock.getInstalledPlugins.mockResolvedValue([]);
  });

  it("install 响应 success:false 时抛错而不是当作成功", async () => {
    pluginServiceMock.install.mockResolvedValue({ success: false, name: "p" });
    await expect(usePluginStore.getState().install("p")).rejects.toThrow();
    expect(usePluginStore.getState().operatingId).toBeNull();
    expect(usePluginStore.getState().error).toBeTruthy();
  });

  it("uninstall 响应 success:false 时抛错而不是当作成功", async () => {
    pluginServiceMock.uninstall.mockResolvedValue({
      success: false,
      name: "p",
    });
    await expect(usePluginStore.getState().uninstall("p")).rejects.toThrow();
    expect(usePluginStore.getState().operatingId).toBeNull();
    expect(usePluginStore.getState().error).toBeTruthy();
  });
});

describe("MCP 市场 store 结果反馈", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useMCPStore.setState({
      error: null,
      operatingId: null,
      installedServers: [],
      selectedServerNames: new Set<string>(),
      confirmUninstallId: null,
    });
    mcpServiceMock.getInstalledServers.mockResolvedValue([]);
  });

  it("install / uninstall 失败返回 false 并保留错误", async () => {
    mcpServiceMock.install.mockRejectedValue(new Error("install boom"));
    expect(await useMCPStore.getState().install("srv")).toBe(false);
    expect(useMCPStore.getState().error).toBe("install boom");

    mcpServiceMock.uninstall.mockRejectedValue(new Error("uninstall boom"));
    expect(await useMCPStore.getState().uninstall("srv")).toBe(false);
    expect(useMCPStore.getState().error).toBe("uninstall boom");
  });

  it("toggleServer 失败回滚并返回 false", async () => {
    const server = {
      name: "srv",
      title: "Srv",
      installedFrom: "official" as const,
      installedAt: 1,
      updatedAt: 1,
      version: "1.0.0",
      enabled: true,
      autoUpdate: false,
      config: { name: "srv", command: "noop", args: [], env: {} },
    };
    useMCPStore.setState({ installedServers: [server] });
    mcpServiceMock.toggleServer.mockRejectedValue(new Error("toggle boom"));

    expect(await useMCPStore.getState().toggleServer("srv", false)).toBe(false);
    expect(useMCPStore.getState().installedServers[0]?.enabled).toBe(true);
    expect(useMCPStore.getState().error).toBe("toggle boom");
  });

  it("批量卸载失败返回 false 且不清空选择", async () => {
    useMCPStore.setState({ selectedServerNames: new Set(["srv"]) });
    mcpServiceMock.uninstall.mockRejectedValue(new Error("batch boom"));
    expect(await useMCPStore.getState().batchUninstall()).toBe(false);
    expect(useMCPStore.getState().selectedServerNames.has("srv")).toBe(true);
  });
});
