import { beforeEach, describe, expect, it, vi } from "vitest";

const pluginServiceMock = vi.hoisted(() => ({
  search: vi.fn(),
  getInstalledPlugins: vi.fn(),
  install: vi.fn(),
  uninstall: vi.fn(),
  getConfig: vi.fn(),
  setConfig: vi.fn(),
  getPluginDetail: vi.fn(),
  getPendingPlugins: vi.fn(),
  getCapabilities: vi.fn(),
  setCapabilities: vi.fn(),
}));

const mcpServiceMock = vi.hoisted(() => ({
  search: vi.fn(),
  install: vi.fn(),
  uninstall: vi.fn(),
  toggleServer: vi.fn(),
  getInstalledServers: vi.fn(),
  addServer: vi.fn(),
  updateServerConfig: vi.fn(),
  verifyServer: vi.fn(),
  toggleTool: vi.fn(),
  listTools: vi.fn(),
  getServerDetail: vi.fn(),
  getRegistries: vi.fn(),
}));

const skillServiceMock = vi.hoisted(() => ({
  getSources: vi.fn(),
  addSource: vi.fn(),
  removeSource: vi.fn(),
  getMarketInstalled: vi.fn(),
  installMarket: vi.fn(),
  uninstallMarket: vi.fn(),
  toggleMarketEnabled: vi.fn(),
  updateMarket: vi.fn(),
  searchMarket: vi.fn(),
}));

vi.mock("../../services/pluginMarketplaceService", () => ({
  pluginMarketplaceService: pluginServiceMock,
}));

vi.mock("../../services/mcpMarketplaceService", () => ({
  mcpMarketplaceService: mcpServiceMock,
}));

vi.mock("../../services/skillService", () => ({
  skillService: skillServiceMock,
}));

vi.mock("@/utils/handleError", () => ({
  handleClientError: vi.fn(),
  extractApiErrorMessage: (error: unknown) =>
    error instanceof Error ? error.message : String(error),
}));

import { usePluginStore } from "../pluginStore";
import { useMCPStore } from "../mcpStore";
import { useSkillStore } from "../skillStore";

describe("插件市场 store 失败反馈", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    usePluginStore.setState({
      error: null,
      operatingId: null,
      query: "",
      installedPlugins: [],
      page: 1,
      pageSize: 20,
      total: 0,
      configStates: {},
      configLoadingId: null,
      configSavingId: null,
      selectedPlugin: null,
      showDetail: false,
      selectedPluginVersions: [],
    });
    pluginServiceMock.search.mockResolvedValue({
      plugins: [],
      total: 0,
      page: 1,
      pageSize: 20,
      hasMore: false,
    });
    pluginServiceMock.getInstalledPlugins.mockResolvedValue([]);
    pluginServiceMock.getPendingPlugins.mockResolvedValue([]);
  });

  it("isInstalled 不按路径子串误判", () => {
    usePluginStore.setState({
      installedPlugins: [
        {
          id: "foo-bar",
          name: "Foo Bar",
          path: "/plugins/installed/node_modules/foo-bar",
        },
      ] as never,
    });
    const store = usePluginStore.getState();
    expect(store.isInstalled("foo-bar")).toBe(true);
    expect(store.isInstalled("bar")).toBe(false);
    expect(store.isInstalled("plugin")).toBe(false);

    usePluginStore.setState({
      installedPlugins: [
        {
          id: "manifest-id",
          name: "Manifest Name",
          path: "/plugins/installed/node_modules/pkg-name",
        },
      ] as never,
    });
    expect(usePluginStore.getState().isInstalled("pkg-name")).toBe(true);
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

  it("getPluginDetail 保存 versions，closeDetail 清空", async () => {
    pluginServiceMock.getPluginDetail.mockResolvedValue({
      plugin: {
        id: "p",
        name: "Plugin P",
        description: "d",
        version: "2.0.0",
        author: "a",
        tags: [],
        downloads: 0,
        rating: 0,
        updatedAt: "2026-01-01",
      },
      versions: [
        { version: "2.0.0", publishedAt: "2026-02-01T00:00:00Z" },
        { version: "1.0.0", publishedAt: "2026-01-01T00:00:00Z" },
      ],
    });
    await usePluginStore.getState().getPluginDetail("p");
    expect(usePluginStore.getState().selectedPluginVersions).toEqual([
      { version: "2.0.0", publishedAt: "2026-02-01T00:00:00Z" },
      { version: "1.0.0", publishedAt: "2026-01-01T00:00:00Z" },
    ]);
    expect(usePluginStore.getState().showDetail).toBe(true);

    usePluginStore.getState().closeDetail();
    expect(usePluginStore.getState().selectedPluginVersions).toEqual([]);
    expect(usePluginStore.getState().showDetail).toBe(false);
  });

  it("能力/配置加载并发时旧请求不提前清空 loadingId", async () => {
    let resolveCapA!: (value: unknown) => void;
    let resolveCapB!: (value: unknown) => void;
    pluginServiceMock.getCapabilities
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveCapA = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveCapB = resolve;
          }),
      );
    const capState = (pluginId: string) => ({
      pluginId,
      declared: [],
      granted: [],
      missing: [],
      unimplemented: [],
      available: [],
      enforced: false,
    });
    const capA = usePluginStore.getState().loadCapabilities("pa");
    const capB = usePluginStore.getState().loadCapabilities("pb");
    resolveCapA(capState("pa"));
    await capA;
    expect(usePluginStore.getState().capabilityLoadingId).toBe("pb");
    resolveCapB(capState("pb"));
    await capB;
    expect(usePluginStore.getState().capabilityLoadingId).toBeNull();
    expect(usePluginStore.getState().capabilityStates.pa).toEqual(
      capState("pa"),
    );
    expect(usePluginStore.getState().capabilityStates.pb).toEqual(
      capState("pb"),
    );

    let resolveCfgA!: (value: unknown) => void;
    let resolveCfgB!: (value: unknown) => void;
    pluginServiceMock.getConfig
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveCfgA = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveCfgB = resolve;
          }),
      );
    const configState = (pluginId: string) => ({
      pluginId,
      items: [],
      values: {},
    });
    const cfgA = usePluginStore.getState().loadConfig("pa");
    const cfgB = usePluginStore.getState().loadConfig("pb");
    resolveCfgA(configState("pa"));
    await cfgA;
    expect(usePluginStore.getState().configLoadingId).toBe("pb");
    resolveCfgB(configState("pb"));
    await cfgB;
    expect(usePluginStore.getState().configLoadingId).toBeNull();
    expect(usePluginStore.getState().configStates.pa).toEqual(
      configState("pa"),
    );
    expect(usePluginStore.getState().configStates.pb).toEqual(
      configState("pb"),
    );
  });

  it("搜索响应同步后端归一化页码", async () => {
    usePluginStore.setState({ page: 5, pageSize: 20, total: 100 });
    pluginServiceMock.search.mockResolvedValueOnce({
      plugins: [{ id: "p1", name: "P1" }],
      total: 10,
      page: 1,
      pageSize: 20,
      hasMore: false,
    });
    await usePluginStore.getState().searchMarket("x");
    expect(usePluginStore.getState().page).toBe(1);
    expect(usePluginStore.getState().searchResults.map((p) => p.id)).toEqual([
      "p1",
    ]);
  });

  it("已安装/挂起列表并发加载乱序时保留最新响应", async () => {
    let resolveInstalled1!: (value: unknown) => void;
    let resolveInstalled2!: (value: unknown) => void;
    pluginServiceMock.getInstalledPlugins
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveInstalled1 = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveInstalled2 = resolve;
          }),
      );
    const installed1 = usePluginStore.getState().loadInstalled();
    const installed2 = usePluginStore.getState().loadInstalled();
    resolveInstalled2([{ id: "new-plugin", name: "New" }]);
    await installed2;
    resolveInstalled1([{ id: "old-plugin", name: "Old" }]);
    await installed1;
    expect(usePluginStore.getState().installedPlugins.map((p) => p.id)).toEqual(
      ["new-plugin"],
    );

    let resolvePending1!: (value: unknown) => void;
    let resolvePending2!: (value: unknown) => void;
    pluginServiceMock.getPendingPlugins
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolvePending1 = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolvePending2 = resolve;
          }),
      );
    const pending1 = usePluginStore.getState().loadPending();
    const pending2 = usePluginStore.getState().loadPending();
    resolvePending2([{ pluginId: "new-pending", pluginName: "New" }]);
    await pending2;
    resolvePending1([{ pluginId: "old-pending", pluginName: "Old" }]);
    await pending1;
    expect(
      usePluginStore.getState().pendingPlugins.map((p) => p.pluginId),
    ).toEqual(["new-pending"]);
  });

  it("能力/配置加载失败记录按插件错误并在重试成功后清除", async () => {
    usePluginStore.setState({
      capabilityErrors: {},
      configErrors: {},
      capabilityLoadingId: null,
      configLoadingId: null,
    });
    pluginServiceMock.getCapabilities.mockRejectedValueOnce(
      new Error("cap load boom"),
    );
    await usePluginStore.getState().loadCapabilities("pe");
    expect(usePluginStore.getState().capabilityErrors.pe).toContain(
      "cap load boom",
    );
    pluginServiceMock.getCapabilities.mockResolvedValueOnce({
      pluginId: "pe",
      declared: [],
      granted: [],
      missing: [],
      unimplemented: [],
      available: [],
      enforced: false,
    });
    await usePluginStore.getState().loadCapabilities("pe");
    expect(usePluginStore.getState().capabilityErrors.pe).toBeUndefined();

    pluginServiceMock.getConfig.mockRejectedValueOnce(
      new Error("cfg load boom"),
    );
    await usePluginStore.getState().loadConfig("pe");
    expect(usePluginStore.getState().configErrors.pe).toContain(
      "cfg load boom",
    );
    pluginServiceMock.getConfig.mockResolvedValueOnce({
      pluginId: "pe",
      items: [],
      values: {},
    });
    await usePluginStore.getState().loadConfig("pe");
    expect(usePluginStore.getState().configErrors.pe).toBeUndefined();
  });

  it("能力/配置读写并发时旧读取不覆盖新保存", async () => {
    usePluginStore.setState({
      capabilityStates: {},
      capabilityLoadingId: null,
      configStates: {},
      configLoadingId: null,
      configSavingId: null,
    });
    const capState = (granted: string[]) => ({
      pluginId: "race-p",
      declared: ["tools"],
      granted,
      missing: [],
      unimplemented: [],
      available: ["tools"],
      enforced: true,
    });
    let resolveCapLoad!: (value: unknown) => void;
    let resolveCapSave!: (value: unknown) => void;
    pluginServiceMock.getCapabilities.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCapLoad = resolve;
        }),
    );
    pluginServiceMock.setCapabilities.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCapSave = resolve;
        }),
    );
    const capLoad = usePluginStore.getState().loadCapabilities("race-p");
    const capSave = usePluginStore
      .getState()
      .saveCapabilities("race-p", ["tools"]);
    resolveCapSave(capState(["tools"]));
    await capSave;
    resolveCapLoad(capState([]));
    await capLoad;
    expect(
      usePluginStore.getState().capabilityStates["race-p"]?.granted,
    ).toEqual(["tools"]);
    expect(usePluginStore.getState().capabilityLoadingId).toBeNull();

    const configView = (a: number) => ({
      pluginId: "race-p",
      items: [],
      values: { a },
    });
    let resolveCfgLoad!: (value: unknown) => void;
    let resolveCfgSave!: (value: unknown) => void;
    pluginServiceMock.getConfig.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCfgLoad = resolve;
        }),
    );
    pluginServiceMock.setConfig.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCfgSave = resolve;
        }),
    );
    const cfgLoad = usePluginStore.getState().loadConfig("race-p");
    const cfgSave = usePluginStore.getState().saveConfig("race-p", { a: 2 });
    resolveCfgSave(configView(2));
    await cfgSave;
    resolveCfgLoad(configView(1));
    await cfgLoad;
    expect(usePluginStore.getState().configStates["race-p"]?.values).toEqual({
      a: 2,
    });
    expect(usePluginStore.getState().configLoadingId).toBeNull();
    expect(usePluginStore.getState().configSavingId).toBeNull();
  });

  it("getPluginDetail 为空设置错误且不打开详情", async () => {
    usePluginStore.setState({
      showDetail: false,
      selectedPlugin: null,
      selectedPluginVersions: [],
    });
    pluginServiceMock.getPluginDetail.mockResolvedValue({
      plugin: null,
      versions: [],
    });
    await usePluginStore.getState().getPluginDetail("missing");
    expect(usePluginStore.getState().error).toContain("未找到");
    expect(usePluginStore.getState().showDetail).toBe(false);
    expect(usePluginStore.getState().selectedPlugin).toBeNull();
  });

  it("getPluginDetail 乱序响应不覆盖最新详情", async () => {
    const detail = (id: string) => ({
      plugin: {
        id,
        name: `Plugin ${id}`,
        description: "d",
        version: "1.0.0",
        author: "a",
        tags: [],
        downloads: 0,
        rating: 0,
        updatedAt: "2026-01-01",
      },
      versions: [],
    });
    let resolveA!: (value: unknown) => void;
    let resolveB!: (value: unknown) => void;
    pluginServiceMock.getPluginDetail
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveA = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveB = resolve;
          }),
      );
    const reqA = usePluginStore.getState().getPluginDetail("a");
    const reqB = usePluginStore.getState().getPluginDetail("b");
    resolveB(detail("b"));
    await reqB;
    resolveA(detail("a"));
    await reqA;
    expect(usePluginStore.getState().selectedPlugin?.id).toBe("b");
    expect(usePluginStore.getState().showDetail).toBe(true);
  });

  it("install 操作中拒绝并发插件操作", async () => {
    let resolveInstall!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      resolveInstall = resolve;
    });
    pluginServiceMock.install.mockImplementationOnce(() => pending);
    const first = usePluginStore.getState().install("p1");
    expect(usePluginStore.getState().operatingId).toBe("p1");
    await expect(usePluginStore.getState().install("p2")).rejects.toThrow(
      "操作进行中",
    );
    expect(pluginServiceMock.install).toHaveBeenCalledTimes(1);

    resolveInstall({ success: true, name: "p1", loaded: true });
    await expect(first).resolves.toEqual({ loaded: true });
    expect(usePluginStore.getState().operatingId).toBeNull();
  });

  it("install 透传 loaded 与 loadError", async () => {
    pluginServiceMock.install.mockResolvedValue({
      success: true,
      name: "p",
      loaded: false,
      loadError: "manifest missing",
    });
    const result = await usePluginStore.getState().install("p");
    expect(result).toEqual({
      loaded: false,
      loadError: "manifest missing",
    });
  });

  it("loadInstalled/loadPending 成功后清除残留 error", async () => {
    usePluginStore.setState({ error: "stale" });
    pluginServiceMock.getInstalledPlugins.mockResolvedValue([]);
    await usePluginStore.getState().loadInstalled();
    expect(usePluginStore.getState().error).toBeNull();

    usePluginStore.setState({ error: "stale" });
    pluginServiceMock.getPendingPlugins.mockResolvedValue([]);
    await usePluginStore.getState().loadPending();
    expect(usePluginStore.getState().error).toBeNull();
  });

  it("install/uninstall 成功后清理能力与配置缓存并保留其它插件", async () => {
    const capability = (pluginId: string) => ({
      pluginId,
      declared: [],
      granted: [],
      missing: [],
      unimplemented: [],
      available: [],
      enforced: false,
    });
    const config = (pluginId: string) => ({
      pluginId,
      items: [],
      values: {},
    });
    usePluginStore.setState({
      capabilityStates: { p: capability("p"), p2: capability("p2") },
      configStates: { p: config("p"), p2: config("p2") },
    });
    pluginServiceMock.uninstall.mockResolvedValue({ success: true, name: "p" });
    await usePluginStore.getState().uninstall("p");
    expect(usePluginStore.getState().capabilityStates.p).toBeUndefined();
    expect(usePluginStore.getState().configStates.p).toBeUndefined();
    expect(usePluginStore.getState().capabilityStates.p2).toBeDefined();
    expect(usePluginStore.getState().configStates.p2).toBeDefined();

    usePluginStore.setState({
      capabilityStates: { p: capability("p"), p2: capability("p2") },
      configStates: { p: config("p"), p2: config("p2") },
    });
    pluginServiceMock.install.mockResolvedValue({
      success: true,
      name: "p",
      loaded: true,
    });
    await usePluginStore.getState().install("p");
    expect(usePluginStore.getState().capabilityStates.p).toBeUndefined();
    expect(usePluginStore.getState().configStates.p).toBeUndefined();
    expect(usePluginStore.getState().capabilityStates.p2).toBeDefined();
    expect(usePluginStore.getState().configStates.p2).toBeDefined();
  });

  it("install/uninstall 成功后刷新挂起列表", async () => {
    pluginServiceMock.getPendingPlugins.mockClear();
    pluginServiceMock.install.mockResolvedValue({
      success: true,
      name: "p",
      loaded: true,
    });
    await usePluginStore.getState().install("p");
    expect(pluginServiceMock.getPendingPlugins).toHaveBeenCalledTimes(1);

    pluginServiceMock.getPendingPlugins.mockClear();
    pluginServiceMock.uninstall.mockResolvedValue({ success: true, name: "p" });
    await usePluginStore.getState().uninstall("p");
    expect(pluginServiceMock.getPendingPlugins).toHaveBeenCalledTimes(1);
  });

  it("能力/配置保存并发时旧请求不提前清空 loadingId", async () => {
    const capState = (pluginId: string) => ({
      pluginId,
      declared: [],
      granted: [],
      missing: [],
      unimplemented: [],
      available: [],
      enforced: false,
    });
    let resolveCapA!: (value: unknown) => void;
    let resolveCapB!: (value: unknown) => void;
    pluginServiceMock.setCapabilities
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveCapA = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveCapB = resolve;
          }),
      );
    const capA = usePluginStore.getState().saveCapabilities("pa", ["x"]);
    expect(usePluginStore.getState().capabilityLoadingId).toBe("pa");
    const capB = usePluginStore.getState().saveCapabilities("pb", ["y"]);
    expect(usePluginStore.getState().capabilityLoadingId).toBe("pb");
    resolveCapA(capState("pa"));
    await capA;
    expect(usePluginStore.getState().capabilityLoadingId).toBe("pb");
    resolveCapB(capState("pb"));
    await capB;
    expect(usePluginStore.getState().capabilityLoadingId).toBeNull();
    expect(usePluginStore.getState().capabilityStates.pa).toEqual(
      capState("pa"),
    );
    expect(usePluginStore.getState().capabilityStates.pb).toEqual(
      capState("pb"),
    );

    const configState = (pluginId: string) => ({
      pluginId,
      items: [],
      values: {},
    });
    let resolveCfgA!: (value: unknown) => void;
    let resolveCfgB!: (value: unknown) => void;
    pluginServiceMock.setConfig
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveCfgA = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveCfgB = resolve;
          }),
      );
    const cfgA = usePluginStore.getState().saveConfig("pa", { a: 1 });
    expect(usePluginStore.getState().configSavingId).toBe("pa");
    const cfgB = usePluginStore.getState().saveConfig("pb", { b: 2 });
    expect(usePluginStore.getState().configSavingId).toBe("pb");
    resolveCfgA(configState("pa"));
    await cfgA;
    expect(usePluginStore.getState().configSavingId).toBe("pb");
    resolveCfgB(configState("pb"));
    await cfgB;
    expect(usePluginStore.getState().configSavingId).toBeNull();
    expect(usePluginStore.getState().configStates.pa).toEqual(
      configState("pa"),
    );
    expect(usePluginStore.getState().configStates.pb).toEqual(
      configState("pb"),
    );
  });

  it("saveCapabilities 成功返回 true、失败返回 false 并设置 error", async () => {
    const baseState = {
      pluginId: "p",
      declared: ["config"],
      granted: [] as string[],
      missing: ["config"],
      unimplemented: [] as string[],
      available: ["config"],
      enforced: true,
    };
    pluginServiceMock.setCapabilities.mockResolvedValueOnce({
      ...baseState,
      granted: ["config"],
      missing: [],
    });
    expect(
      await usePluginStore.getState().saveCapabilities("p", ["config"]),
    ).toBe(true);
    expect(usePluginStore.getState().capabilityStates.p?.granted).toEqual([
      "config",
    ]);

    pluginServiceMock.setCapabilities.mockRejectedValueOnce(
      new Error("cap denied"),
    );
    expect(
      await usePluginStore.getState().saveCapabilities("p", ["config"]),
    ).toBe(false);
    expect(usePluginStore.getState().error).toBe("cap denied");
    expect(usePluginStore.getState().capabilityLoadingId).toBeNull();
  });

  it("setPage 归一化非法页码并使用归一化值请求", async () => {
    pluginServiceMock.search.mockImplementation(
      async (params: { page?: number }) => ({
        plugins: [],
        total: 100,
        page: params.page ?? 1,
        pageSize: 20,
        hasMore: false,
      }),
    );
    const cases: Array<[number, number]> = [
      [0, 1],
      [-5, 1],
      [2.9, 2],
      [Number.NaN, 1],
      [Number.POSITIVE_INFINITY, 1],
    ];
    for (const [input, expected] of cases) {
      await usePluginStore.getState().setPage(input);
      expect(usePluginStore.getState().page).toBe(expected);
      expect(pluginServiceMock.search).toHaveBeenLastCalledWith({
        query: "",
        page: expected,
        pageSize: 20,
      });
    }
  });

  it("searchMarket 乱序响应不覆盖最新查询结果", async () => {
    let resolveOld!: (value: unknown) => void;
    const oldPromise = new Promise((resolve) => {
      resolveOld = resolve;
    });
    const oldPlugin = { id: "old", name: "Old" };
    const newPlugin = { id: "new", name: "New" };
    pluginServiceMock.search
      .mockImplementationOnce(() => oldPromise)
      .mockResolvedValueOnce({
        plugins: [newPlugin],
        total: 1,
        page: 1,
        pageSize: 20,
        hasMore: false,
      });
    const oldReq = usePluginStore.getState().searchMarket("old");
    const newReq = usePluginStore.getState().searchMarket("new");
    await newReq;
    expect(usePluginStore.getState().searchResults.map((p) => p.id)).toEqual([
      "new",
    ]);

    resolveOld({
      plugins: [oldPlugin],
      total: 1,
      page: 1,
      pageSize: 20,
      hasMore: false,
    });
    await oldReq;
    expect(usePluginStore.getState().searchResults.map((p) => p.id)).toEqual([
      "new",
    ]);
    expect(usePluginStore.getState().isLoading).toBe(false);
  });

  it("配置加载/保存失败返回 false 并保留错误，成功刷新缓存", async () => {
    const view = { pluginId: "p", items: [], values: { a: 1 } };
    pluginServiceMock.getConfig.mockResolvedValue(view);
    await usePluginStore.getState().loadConfig("p");
    expect(usePluginStore.getState().configStates.p).toEqual(view);

    pluginServiceMock.setConfig.mockResolvedValue({
      pluginId: "p",
      items: [],
      values: { a: 2 },
    });
    expect(await usePluginStore.getState().saveConfig("p", { a: 2 })).toBe(
      true,
    );
    expect(usePluginStore.getState().configStates.p?.values).toEqual({ a: 2 });

    pluginServiceMock.setConfig.mockRejectedValue(new Error("校验失败"));
    expect(await usePluginStore.getState().saveConfig("p", { a: 3 })).toBe(
      false,
    );
    expect(usePluginStore.getState().error).toBe("校验失败");
    expect(usePluginStore.getState().configSavingId).toBeNull();
  });

  it("查询变更重置到第 1 页，setPage 触发对应页请求", async () => {
    usePluginStore.setState({ page: 3, query: "old" });
    usePluginStore.getState().setQuery("new");
    expect(usePluginStore.getState().page).toBe(1);

    pluginServiceMock.search.mockResolvedValue({
      plugins: [],
      total: 42,
      page: 2,
      pageSize: 20,
      hasMore: true,
    });
    await usePluginStore.getState().setPage(2);
    expect(pluginServiceMock.search).toHaveBeenCalledWith({
      query: "new",
      page: 2,
      pageSize: 20,
    });
    expect(usePluginStore.getState().page).toBe(2);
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
    mcpServiceMock.listTools.mockResolvedValue({ tools: [], total: 0 });
  });

  it("setPage 归一化非法页码", () => {
    const cases: Array<[number, number]> = [
      [0, 1],
      [-5, 1],
      [2.9, 2],
      [Number.NaN, 1],
      [Number.POSITIVE_INFINITY, 1],
    ];
    for (const [input, expected] of cases) {
      useMCPStore.getState().setPage(input);
      expect(useMCPStore.getState().page).toBe(expected);
    }
  });

  it("install / uninstall 失败返回 false 并保留错误", async () => {
    mcpServiceMock.install.mockRejectedValue(new Error("install boom"));
    expect(await useMCPStore.getState().install("srv")).toBe(false);
    expect(useMCPStore.getState().error).toBe("install boom");

    mcpServiceMock.uninstall.mockRejectedValue(new Error("uninstall boom"));
    expect(await useMCPStore.getState().uninstall("srv")).toBe(false);
    expect(useMCPStore.getState().error).toBe("uninstall boom");
  });

  it("toggleServer 操作中幂等防并发", async () => {
    let resolveToggle!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      resolveToggle = resolve;
    });
    mcpServiceMock.toggleServer.mockImplementationOnce(() => pending);
    mcpServiceMock.listTools.mockResolvedValue({ tools: [], total: 0 });

    const first = useMCPStore.getState().toggleServer("srv", false);
    expect(useMCPStore.getState().operatingId).toBe("srv");
    const second = await useMCPStore.getState().toggleServer("srv", true);
    expect(second).toBe(false);
    expect(mcpServiceMock.toggleServer).toHaveBeenCalledTimes(1);

    resolveToggle({ success: true, serverId: "srv" });
    expect(await first).toBe(true);
    expect(useMCPStore.getState().operatingId).toBeNull();
  });

  it("toggleServer 成功后刷新工具列表", async () => {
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
    mcpServiceMock.toggleServer.mockResolvedValue({
      success: true,
      serverId: "srv",
    });
    mcpServiceMock.listTools.mockResolvedValue({ tools: [], total: 0 });
    mcpServiceMock.listTools.mockClear();
    expect(await useMCPStore.getState().toggleServer("srv", false)).toBe(true);
    expect(mcpServiceMock.listTools).toHaveBeenCalledTimes(1);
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

  it("searchMarket 旧请求失败不覆盖新请求结果与 loading", async () => {
    let rejectOld!: (reason: unknown) => void;
    const oldPromise = new Promise((_, reject) => {
      rejectOld = reject;
    });
    mcpServiceMock.search
      .mockImplementationOnce(() => oldPromise)
      .mockResolvedValueOnce([{ server: { name: "new" } }]);
    const oldReq = useMCPStore.getState().searchMarket("old", "all");
    const newReq = useMCPStore.getState().searchMarket("new", "all");
    await newReq;
    expect(useMCPStore.getState().searchResults).toEqual([
      { server: { name: "new" } },
    ]);

    rejectOld(new Error("old boom"));
    await oldReq;
    expect(useMCPStore.getState().searchResults).toEqual([
      { server: { name: "new" } },
    ]);
    expect(useMCPStore.getState().error).toBeNull();
    expect(useMCPStore.getState().isLoading).toBe(false);
  });

  it("loadInstalled 乱序响应不覆盖最新列表", async () => {
    let resolveOld!: (value: unknown) => void;
    let resolveNew!: (value: unknown) => void;
    mcpServiceMock.getInstalledServers
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOld = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveNew = resolve;
          }),
      );
    const oldReq = useMCPStore.getState().loadInstalled();
    const newReq = useMCPStore.getState().loadInstalled();
    resolveNew([{ name: "new" }]);
    await newReq;
    resolveOld([{ name: "old" }]);
    await oldReq;
    expect(useMCPStore.getState().installedServers.map((s) => s.name)).toEqual([
      "new",
    ]);
  });

  it("loadAllTools 乱序响应不覆盖最新工具列表", async () => {
    let resolveOld!: (value: unknown) => void;
    let resolveNew!: (value: unknown) => void;
    mcpServiceMock.listTools
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOld = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveNew = resolve;
          }),
      );
    const tool = (name: string) => ({
      name,
      description: "",
      server: "srv",
      inputSchema: {},
      enabled: true,
      serverEnabled: true,
    });
    const oldReq = useMCPStore.getState().loadAllTools();
    const newReq = useMCPStore.getState().loadAllTools();
    expect(useMCPStore.getState().toolsLoading).toBe(true);
    resolveNew({ tools: [tool("new")], total: 1 });
    await newReq;
    expect(useMCPStore.getState().allTools.map((t) => t.name)).toEqual(["new"]);
    expect(useMCPStore.getState().toolsLoading).toBe(false);
    resolveOld({ tools: [tool("old")], total: 1 });
    await oldReq;
    expect(useMCPStore.getState().allTools.map((t) => t.name)).toEqual(["new"]);
    expect(useMCPStore.getState().toolsLoading).toBe(false);
  });

  it("getServerDetail 乱序响应不覆盖最新详情", async () => {
    let resolveA!: (value: unknown) => void;
    let resolveB!: (value: unknown) => void;
    mcpServiceMock.getServerDetail
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveA = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveB = resolve;
          }),
      );
    const reqA = useMCPStore.getState().getServerDetail("a");
    const reqB = useMCPStore.getState().getServerDetail("b");
    resolveB({ name: "b", title: "B" });
    await reqB;
    resolveA({ name: "a", title: "A" });
    await reqA;
    expect(useMCPStore.getState().selectedServerDetail?.name).toBe("b");
    expect(useMCPStore.getState().showDetail).toBe(true);
    expect(useMCPStore.getState().isLoading).toBe(false);
  });

  it("getServerDetail 为空设置错误；loadRegistries 成功清除旧错误", async () => {
    useMCPStore.setState({
      error: null,
      showDetail: false,
      selectedServerDetail: null,
    });
    mcpServiceMock.getServerDetail.mockResolvedValue(null);
    await useMCPStore.getState().getServerDetail("missing");
    expect(useMCPStore.getState().error).toContain("missing");
    expect(useMCPStore.getState().error).toContain("未找到");
    expect(useMCPStore.getState().showDetail).toBe(false);

    useMCPStore.setState({ error: "stale" });
    mcpServiceMock.getRegistries.mockResolvedValue([]);
    await useMCPStore.getState().loadRegistries();
    expect(useMCPStore.getState().error).toBeNull();

    mcpServiceMock.getRegistries.mockRejectedValue(new Error("reg boom"));
    await useMCPStore.getState().loadRegistries();
    expect(useMCPStore.getState().error).toBe("reg boom");
  });

  it("loadInstalled/loadAllTools 成功后清除残留 error", async () => {
    useMCPStore.setState({ error: "stale" });
    mcpServiceMock.getInstalledServers.mockResolvedValue([]);
    await useMCPStore.getState().loadInstalled();
    expect(useMCPStore.getState().error).toBeNull();

    useMCPStore.setState({ error: "stale" });
    mcpServiceMock.listTools.mockResolvedValue({ tools: [], total: 0 });
    await useMCPStore.getState().loadAllTools();
    expect(useMCPStore.getState().error).toBeNull();
  });

  it("loadAllTools 透传 serverEnabled", async () => {
    mcpServiceMock.listTools.mockResolvedValue({
      tools: [
        {
          name: "tool-a",
          description: "demo",
          server: "srv",
          inputSchema: {},
          enabled: false,
          serverEnabled: false,
        },
      ],
      total: 1,
    });
    await useMCPStore.getState().loadAllTools();
    expect(useMCPStore.getState().allTools[0]?.serverEnabled).toBe(false);
  });

  it("分类与第三方来源筛选保持不变量", () => {
    useMCPStore.setState({
      filters: { search: "", registry: "official", sourceRegistry: "github" },
    });
    useMCPStore.getState().setFilters({ registry: "official" });
    expect(useMCPStore.getState().filters.sourceRegistry).toBe("");

    useMCPStore.getState().setFilters({ sourceRegistry: "github" });
    expect(useMCPStore.getState().filters.registry).toBe("third_party");

    useMCPStore.setState({
      filters: { search: "", registry: "official", sourceRegistry: "github" },
    });
    useMCPStore.getState().setSourceRegistry("github");
    expect(useMCPStore.getState().filters).toEqual({
      search: "",
      registry: "third_party",
      sourceRegistry: "github",
    });

    useMCPStore.getState().setFilters({
      registry: "official",
      sourceRegistry: "github",
    });
    expect(useMCPStore.getState().filters).toEqual({
      search: "",
      registry: "official",
      sourceRegistry: "github",
    });
  });

  it("toggleTool 操作中幂等防并发", async () => {
    let resolveToggle!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      resolveToggle = resolve;
    });
    useMCPStore.setState({
      allTools: [
        {
          name: "tool-a",
          description: "",
          server: "srv",
          inputSchema: {},
          enabled: true,
          serverEnabled: true,
        },
      ],
      toolOperatingKey: null,
    });
    mcpServiceMock.toggleTool.mockImplementationOnce(() => pending);
    const first = useMCPStore.getState().toggleTool("tool-a", "srv", false);
    expect(useMCPStore.getState().toolOperatingKey).toBe("srv:tool-a");
    await useMCPStore.getState().toggleTool("tool-a", "srv", true);
    expect(mcpServiceMock.toggleTool).toHaveBeenCalledTimes(1);

    resolveToggle(undefined);
    await first;
    expect(useMCPStore.getState().toolOperatingKey).toBeNull();
    expect(useMCPStore.getState().allTools[0]?.enabled).toBe(false);
  });

  it("install 成功后刷新已安装列表与工具列表", async () => {
    mcpServiceMock.install.mockResolvedValue({ success: true });
    mcpServiceMock.getInstalledServers.mockClear();
    mcpServiceMock.listTools.mockClear();
    expect(await useMCPStore.getState().install("srv")).toBe(true);
    expect(mcpServiceMock.getInstalledServers).toHaveBeenCalled();
    expect(mcpServiceMock.listTools).toHaveBeenCalled();
  });

  it("saveServerConfig 成功后刷新工具列表", async () => {
    mcpServiceMock.addServer.mockResolvedValue({ success: true });
    mcpServiceMock.listTools.mockClear();
    expect(
      await useMCPStore.getState().saveServerConfig(null, {
        name: "manual",
        title: "Manual",
        description: "",
        transport: "stdio",
        command: "npx",
        args: ["-y", "pkg"],
        env: {},
      }),
    ).toBe(true);
    expect(mcpServiceMock.listTools).toHaveBeenCalled();
  });

  it("uninstall 成功后刷新已安装列表与工具列表", async () => {
    useMCPStore.setState({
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
    });
    mcpServiceMock.uninstall.mockResolvedValue({ success: true });
    mcpServiceMock.getInstalledServers.mockClear();
    mcpServiceMock.listTools.mockClear();
    expect(await useMCPStore.getState().uninstall("srv")).toBe(true);
    expect(mcpServiceMock.getInstalledServers).toHaveBeenCalled();
    expect(mcpServiceMock.listTools).toHaveBeenCalled();
  });

  it("批量启用成功后刷新已安装与工具列表并清空选择", async () => {
    const server = {
      name: "srv",
      title: "Srv",
      installedFrom: "official" as const,
      installedAt: 1,
      updatedAt: 1,
      version: "1.0.0",
      enabled: false,
      autoUpdate: false,
      config: { name: "srv", command: "noop", args: [], env: {} },
    };
    useMCPStore.setState({
      installedServers: [server],
      selectedServerNames: new Set(["srv"]),
    });
    mcpServiceMock.toggleServer.mockResolvedValue({
      success: true,
      serverId: "srv",
    });
    mcpServiceMock.getInstalledServers.mockResolvedValue([
      { ...server, enabled: true },
    ]);
    mcpServiceMock.listTools.mockClear();
    expect(await useMCPStore.getState().batchEnable()).toBe(true);
    expect(mcpServiceMock.getInstalledServers).toHaveBeenCalled();
    expect(mcpServiceMock.listTools).toHaveBeenCalled();
    expect(useMCPStore.getState().selectedServerNames.size).toBe(0);
  });

  it("批量卸载部分失败仍处理其余项、刷新状态并保留失败选择", async () => {
    const mkServer = (name: string) => ({
      name,
      title: name,
      installedFrom: "official" as const,
      installedAt: 1,
      updatedAt: 1,
      version: "1.0.0",
      enabled: true,
      autoUpdate: false,
      config: { name, command: "noop", args: [], env: {} },
    });
    useMCPStore.setState({
      installedServers: [mkServer("a"), mkServer("b")],
      selectedServerNames: new Set(["a", "b"]),
    });
    mcpServiceMock.uninstall.mockImplementation((name: string) =>
      name === "a"
        ? Promise.resolve({ success: true })
        : Promise.reject(new Error("b uninstall boom")),
    );
    mcpServiceMock.getInstalledServers.mockResolvedValue([mkServer("b")]);
    mcpServiceMock.listTools.mockClear();
    expect(await useMCPStore.getState().batchUninstall()).toBe(false);
    expect(mcpServiceMock.uninstall).toHaveBeenCalledTimes(2);
    expect(mcpServiceMock.getInstalledServers).toHaveBeenCalled();
    expect(mcpServiceMock.listTools).toHaveBeenCalled();
    expect(useMCPStore.getState().selectedServerNames).toEqual(new Set(["b"]));
    expect(useMCPStore.getState().error).toContain("b uninstall boom");
  });

  it("批量卸载失败返回 false 且不清空选择", async () => {
    useMCPStore.setState({ selectedServerNames: new Set(["srv"]) });
    mcpServiceMock.uninstall.mockRejectedValue(new Error("batch boom"));
    expect(await useMCPStore.getState().batchUninstall()).toBe(false);
    expect(useMCPStore.getState().selectedServerNames.has("srv")).toBe(true);
  });

  it("verifyServer 成功后刷新已安装列表与工具列表，失败保留错误", async () => {
    mcpServiceMock.verifyServer.mockResolvedValue({
      success: true,
      connected: true,
      status: "connected",
    });
    mcpServiceMock.listTools.mockResolvedValue({ tools: [], total: 0 });
    await useMCPStore.getState().verifyServer("srv");
    expect(mcpServiceMock.getInstalledServers).toHaveBeenCalled();
    expect(mcpServiceMock.listTools).toHaveBeenCalled();
    expect(useMCPStore.getState().verifyingServer).toBeNull();

    mcpServiceMock.verifyServer.mockResolvedValue({
      success: false,
      connected: false,
      status: "failed",
      error: "refused",
    });
    mcpServiceMock.listTools.mockClear();
    await useMCPStore.getState().verifyServer("srv");
    expect(mcpServiceMock.listTools).not.toHaveBeenCalled();
    expect(useMCPStore.getState().error).toContain("refused");
  });

  it("saveServerConfig 按新增/编辑调用 service，失败返回 false", async () => {
    const payload = {
      name: "manual",
      title: "Manual",
      description: "",
      transport: "stdio" as const,
      command: "npx",
      args: ["-y", "pkg"],
      env: {},
    };
    mcpServiceMock.addServer.mockResolvedValue({ success: true });
    expect(await useMCPStore.getState().saveServerConfig(null, payload)).toBe(
      true,
    );
    expect(mcpServiceMock.addServer).toHaveBeenCalledWith(payload);
    expect(mcpServiceMock.getInstalledServers).toHaveBeenCalled();

    mcpServiceMock.updateServerConfig.mockResolvedValue({ success: true });
    expect(
      await useMCPStore.getState().saveServerConfig(
        {
          name: "manual",
          title: "Manual",
          installedFrom: "third_party",
          installedAt: 1,
          updatedAt: 1,
          version: "1.0.0",
          enabled: true,
          autoUpdate: false,
          config: { name: "manual", command: "npx", args: [], env: {} },
        },
        payload,
      ),
    ).toBe(true);
    expect(mcpServiceMock.updateServerConfig).toHaveBeenCalledWith(
      "manual",
      payload,
    );

    mcpServiceMock.updateServerConfig.mockRejectedValue(new Error("保存失败"));
    expect(
      await useMCPStore.getState().saveServerConfig(
        {
          name: "manual",
          title: "Manual",
          installedFrom: "third_party",
          installedAt: 1,
          updatedAt: 1,
          version: "1.0.0",
          enabled: true,
          autoUpdate: false,
          config: { name: "manual", command: "npx", args: [], env: {} },
        },
        payload,
      ),
    ).toBe(false);
    expect(useMCPStore.getState().error).toBe("保存失败");
  });
});

describe("技能市场自定义源失败反馈", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSkillStore.setState({
      error: null,
      availableSources: [],
      marketSource: "",
    });
  });

  it("筛选/搜索/切换来源重置页码，setPage 归一化", () => {
    const store = useSkillStore.getState();
    useSkillStore.setState({ page: 3 });
    store.setSearchQuery("x");
    expect(useSkillStore.getState().page).toBe(1);

    useSkillStore.setState({ page: 3 });
    store.setCategoryFilter("dev");
    expect(useSkillStore.getState().page).toBe(1);

    useSkillStore.setState({ page: 3 });
    store.setSourceFilter("local");
    expect(useSkillStore.getState().page).toBe(1);

    useSkillStore.setState({ page: 3 });
    store.setMarketSource("github");
    expect(useSkillStore.getState().page).toBe(1);

    store.setPage(0);
    expect(useSkillStore.getState().page).toBe(1);
    store.setPage(-5);
    expect(useSkillStore.getState().page).toBe(1);
    store.setPage(2.9);
    expect(useSkillStore.getState().page).toBe(2);
    store.setPage(Number.NaN);
    expect(useSkillStore.getState().page).toBe(1);
  });

  it("searchMarket 乱序响应不覆盖最新查询结果", async () => {
    let resolveOld!: (value: unknown) => void;
    const oldPromise = new Promise((resolve) => {
      resolveOld = resolve;
    });
    skillServiceMock.searchMarket
      .mockImplementationOnce(() => oldPromise)
      .mockResolvedValueOnce([{ skill: { id: "new" }, source: "clawhub" }]);
    const oldReq = useSkillStore.getState().searchMarket("old");
    const newReq = useSkillStore.getState().searchMarket("new");
    await newReq;
    expect(
      useSkillStore.getState().searchResults.map((r) => r.skill.id),
    ).toEqual(["new"]);

    resolveOld([{ skill: { id: "old" }, source: "clawhub" }]);
    await oldReq;
    expect(
      useSkillStore.getState().searchResults.map((r) => r.skill.id),
    ).toEqual(["new"]);
    expect(useSkillStore.getState().isLoading).toBe(false);
  });

  it("安装/卸载/启停操作中拒绝并发调用", async () => {
    let resolveInstall!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      resolveInstall = resolve;
    });
    skillServiceMock.getMarketInstalled.mockResolvedValue([]);
    skillServiceMock.installMarket.mockImplementationOnce(() => pending);
    const first = useSkillStore.getState().installMarketSkill("s1");
    expect(useSkillStore.getState().operatingId).toBe("s1");
    await expect(
      useSkillStore.getState().installMarketSkill("s2"),
    ).rejects.toThrow("操作进行中");
    await expect(
      useSkillStore.getState().uninstallMarketSkill("s1"),
    ).rejects.toThrow("操作进行中");
    await expect(
      useSkillStore.getState().toggleMarketSkill("s1", true),
    ).rejects.toThrow("操作进行中");
    expect(skillServiceMock.installMarket).toHaveBeenCalledTimes(1);

    resolveInstall({});
    await first;
    expect(useSkillStore.getState().operatingId).toBeNull();
  });

  it("自定义源添加/删除成功后清理旧错误", async () => {
    useSkillStore.setState({ error: "stale" });
    skillServiceMock.addSource.mockResolvedValue(["hub"]);
    await useSkillStore
      .getState()
      .addCustomSource("hub", "https://hub.example.com");
    expect(useSkillStore.getState().error).toBeNull();
    expect(useSkillStore.getState().availableSources).toEqual(["hub"]);

    useSkillStore.setState({ error: "stale", marketSource: "hub" });
    skillServiceMock.removeSource.mockResolvedValue([]);
    await useSkillStore.getState().removeCustomSource("hub");
    expect(useSkillStore.getState().error).toBeNull();
    expect(useSkillStore.getState().marketSource).toBe("");
    expect(useSkillStore.getState().availableSources).toEqual([]);
  });

  it("addCustomSource/removeCustomSource 失败时抛错并写入 error", async () => {
    skillServiceMock.addSource.mockRejectedValue(new Error("仅支持 https://"));
    await expect(
      useSkillStore.getState().addCustomSource("bad", "http://x"),
    ).rejects.toThrow("仅支持 https://");
    expect(useSkillStore.getState().error).toBe("仅支持 https://");

    skillServiceMock.removeSource.mockRejectedValue(new Error("remove fail"));
    await expect(
      useSkillStore.getState().removeCustomSource("bad"),
    ).rejects.toThrow("remove fail");
    expect(useSkillStore.getState().error).toBe("remove fail");
  });

  it("批量更新进行中忽略重复触发", async () => {
    skillServiceMock.getMarketInstalled.mockResolvedValue([]);
    useSkillStore.setState({
      marketInstalled: [
        { meta: { id: "s1" }, enabled: true, hasUpdate: true },
      ] as never,
      updatingIds: new Set(["s1"]),
    });
    skillServiceMock.updateMarket.mockClear();
    await useSkillStore.getState().updateAllMarketSkills();
    expect(skillServiceMock.updateMarket).not.toHaveBeenCalled();
  });

  it("批量更新部分失败时抛错且刷新列表、清理 updatingIds", async () => {
    useSkillStore.setState({
      marketInstalled: [
        {
          meta: {
            id: "skill-a",
            name: "A",
            version: "1.0.0",
            description: "",
            author: "a",
          },
          installPath: "/a",
          installedAt: 1,
          updatedAt: 1,
          enabled: true,
          files: [],
          hasUpdate: true,
        },
        {
          meta: {
            id: "skill-b",
            name: "B",
            version: "1.0.0",
            description: "",
            author: "a",
          },
          installPath: "/b",
          installedAt: 1,
          updatedAt: 1,
          enabled: true,
          files: [],
          hasUpdate: true,
        },
      ],
      updatingIds: new Set<string>(),
      error: null,
    });
    skillServiceMock.updateMarket.mockImplementation((id: string) =>
      id === "skill-a"
        ? Promise.resolve({ id, version: "2.0.0" })
        : Promise.reject(new Error("update fail")),
    );
    skillServiceMock.getMarketInstalled.mockResolvedValue([]);

    await expect(
      useSkillStore.getState().updateAllMarketSkills(),
    ).rejects.toThrow();
    expect(useSkillStore.getState().error).toContain("1 个技能更新失败");
    expect(useSkillStore.getState().updatingIds.size).toBe(0);
    expect(skillServiceMock.getMarketInstalled).toHaveBeenCalled();
  });
});
