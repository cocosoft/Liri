import { create } from "zustand";
import {
  pluginMarketplaceService,
  type MarketplacePlugin,
  type InstalledPlugin,
  type PendingPlugin,
  type PluginCapabilityState,
  type PluginConfigView,
  type MarketplacePluginVersion,
} from "../services/pluginMarketplaceService";
import { handleClientError } from "@/utils/handleError";

interface PluginStoreState {
  /** 市场搜索结果 */
  searchResults: MarketplacePlugin[];
  /** 搜索总数 */
  total: number;
  /** 已安装插件 */
  installedPlugins: InstalledPlugin[];
  /** 响应式挂起插件（inject 必需服务缺失等待中，4.4） */
  pendingPlugins: PendingPlugin[];
  /** 搜索关键字 */
  query: string;
  /** 加载状态 */
  isLoading: boolean;
  /** 操作中的插件 ID */
  operatingId: string | null;
  /** 错误信息 */
  error: string | null;
  /** 当前详情 */
  selectedPlugin: MarketplacePlugin | null;
  /** 当前插件版本列表 */
  selectedPluginVersions: MarketplacePluginVersion[];
  /** 详情弹窗 */
  showDetail: boolean;
  /** 卸载确认 */
  confirmUninstallId: string | null;
  /** 分页 */
  page: number;
  pageSize: number;
  /** 已加载的能力状态（按插件 id 缓存；T25-08 P2 勾选授权） */
  capabilityStates: Record<string, PluginCapabilityState>;
  /** 能力状态加载失败信息（按插件 id） */
  capabilityErrors: Record<string, string>;
  /** 正在读写能力状态的插件 id（兼容字段；issue #2311 并发态看 capabilityLoadingIds） */
  capabilityLoadingId: string | null;
  /** issue #2311：按插件独立的并发 loading 状态 */
  capabilityLoadingIds: Record<string, boolean>;
  /** 已加载的插件配置视图（按插件 id 缓存） */
  configStates: Record<string, PluginConfigView>;
  /** 配置视图加载失败信息（按插件 id） */
  configErrors: Record<string, string>;
  /** 正在读取配置的插件 id（兼容字段） */
  configLoadingId: string | null;
  /** issue #2311：按插件独立的并发配置加载状态 */
  configLoadingIds: Record<string, boolean>;
  /** 正在保存配置的插件 id（兼容字段） */
  configSavingId: string | null;
  /** issue #2311：按插件独立的并发配置保存状态 */
  configSavingIds: Record<string, boolean>;

  searchMarket: (query?: string) => Promise<void>;
  loadInstalled: () => Promise<void>;
  loadPending: () => Promise<void>;
  install: (
    pluginId: string,
  ) => Promise<{ loaded: boolean; loadError?: string }>;
  uninstall: (pluginId: string) => Promise<void>;
  getPluginDetail: (pluginId: string) => Promise<void>;
  loadCapabilities: (pluginId: string) => Promise<void>;
  saveCapabilities: (pluginId: string, granted: string[]) => Promise<boolean>;
  loadConfig: (pluginId: string) => Promise<void>;
  saveConfig: (
    pluginId: string,
    values: Record<string, unknown>,
  ) => Promise<boolean>;
  setQuery: (query: string) => void;
  clearError: () => void;
  closeDetail: () => void;
  promptUninstall: (pluginId: string) => void;
  cancelUninstall: () => void;
  setPage: (page: number) => Promise<void>;
  isInstalled: (name: string) => boolean;
}

function withoutPluginKey<T>(
  map: Record<string, T>,
  pluginId: string,
): Record<string, T> {
  if (!(pluginId in map)) return map;
  const next = { ...map };
  delete next[pluginId];
  return next;
}

function pluginPathMatchesName(
  pluginPath: string | undefined,
  name: string,
): boolean {
  if (!pluginPath || !name) return false;
  const normalized = pluginPath.replace(/\\/g, "/").replace(/\/+$/, "");
  return (
    normalized.endsWith(`/node_modules/${name}`) ||
    normalized.endsWith(`/${name}`)
  );
}

let searchMarketRequestSeq = 0;
let detailRequestSeq = 0;
let installedRequestSeq = 0;
let pendingRequestSeq = 0;
let capabilityOpSeq = 0;
const capabilityOpTokens = new Map<string, number>();
let configOpSeq = 0;
const configOpTokens = new Map<string, number>();
let configLoadSeq = 0;
const configLoadTokens = new Map<string, number>();
let saveConfigSeq = 0;
const saveConfigTokens = new Map<string, number>();

/** issue #2105：安装/卸载后使该插件在途能力/配置请求失效 */
function invalidatePluginOperations(pluginId: string): void {
  capabilityOpSeq += 1;
  capabilityOpTokens.delete(pluginId);
  configOpSeq += 1;
  configOpTokens.delete(pluginId);
  configLoadSeq += 1;
  configLoadTokens.delete(pluginId);
  saveConfigSeq += 1;
  saveConfigTokens.delete(pluginId);
}

export const usePluginStore = create<PluginStoreState>((set, get) => ({
  searchResults: [],
  total: 0,
  installedPlugins: [],
  pendingPlugins: [],
  query: "",
  isLoading: false,
  operatingId: null,
  error: null,
  selectedPlugin: null,
  selectedPluginVersions: [],
  showDetail: false,
  confirmUninstallId: null,
  page: 1,
  pageSize: 20,
  capabilityStates: {},
  capabilityErrors: {},
  capabilityLoadingId: null,
  capabilityLoadingIds: {},
  configStates: {},
  configErrors: {},
  configLoadingId: null,
  configLoadingIds: {},
  configSavingId: null,
  configSavingIds: {},

  searchMarket: async (query) => {
    const requestId = ++searchMarketRequestSeq;
    const { page, pageSize } = get();
    set({ isLoading: true, error: null });
    try {
      const result = await pluginMarketplaceService.search({
        query,
        page,
        pageSize,
      });
      if (requestId !== searchMarketRequestSeq) return;
      const nextPage =
        typeof result.page === "number" &&
        Number.isFinite(result.page) &&
        result.page >= 1
          ? Math.floor(result.page)
          : page;
      set({
        searchResults: result.plugins,
        total: result.total,
        page: nextPage,
      });
    } catch (err) {
      if (requestId !== searchMarketRequestSeq) return;
      handleClientError(err, {
        module: "stores:plugins",
        action: "searchMarket",
      });
      set({ error: String(err) });
    } finally {
      if (requestId === searchMarketRequestSeq) {
        set({ isLoading: false });
      }
    }
  },

  loadInstalled: async () => {
    const requestId = ++installedRequestSeq;
    set({ error: null });
    try {
      const plugins = await pluginMarketplaceService.getInstalledPlugins();
      if (requestId !== installedRequestSeq) return;
      set({ installedPlugins: plugins });
    } catch (err) {
      if (requestId !== installedRequestSeq) return;
      handleClientError(err, {
        module: "stores:plugins",
        action: "loadInstalled",
      });
      set({ error: String(err) });
    }
  },

  loadPending: async () => {
    const requestId = ++pendingRequestSeq;
    set({ error: null });
    try {
      const pending = await pluginMarketplaceService.getPendingPlugins();
      if (requestId !== pendingRequestSeq) return;
      set({ pendingPlugins: pending });
    } catch (err) {
      if (requestId !== pendingRequestSeq) return;
      handleClientError(err, {
        module: "stores:plugins",
        action: "loadPending",
      });
      set({ error: String(err) });
    }
  },

  install: async (pluginId) => {
    if (get().operatingId) {
      const message = "已有插件操作进行中";
      set({ error: message });
      throw new Error(message);
    }
    set({ operatingId: pluginId, error: null });
    try {
      const result = await pluginMarketplaceService.install(pluginId);
      if (!result?.success) {
        throw new Error(result?.name || pluginId);
      }
      await get().loadInstalled();
      await get().loadPending();
      await get().searchMarket(get().query);
      invalidatePluginOperations(pluginId);
      set((prev) => ({
        capabilityLoadingId:
          prev.capabilityLoadingId === pluginId
            ? null
            : prev.capabilityLoadingId,
        configLoadingId:
          prev.configLoadingId === pluginId ? null : prev.configLoadingId,
        capabilityStates: withoutPluginKey(prev.capabilityStates, pluginId),
        capabilityErrors: withoutPluginKey(prev.capabilityErrors, pluginId),
        configStates: withoutPluginKey(prev.configStates, pluginId),
        configErrors: withoutPluginKey(prev.configErrors, pluginId),
      }));
      return {
        loaded: result.loaded !== false,
        ...(result.loadError ? { loadError: result.loadError } : {}),
      };
    } catch (err) {
      handleClientError(err, { module: "stores:plugins", action: "install" });
      set({ error: err instanceof Error ? err.message : String(err) });
      throw err;
    } finally {
      set({ operatingId: null });
    }
  },

  uninstall: async (pluginId) => {
    if (get().operatingId) {
      const message = "已有插件操作进行中";
      set({ error: message });
      throw new Error(message);
    }
    set({ operatingId: pluginId, error: null });
    try {
      const result = await pluginMarketplaceService.uninstall(pluginId);
      if (!result?.success) {
        throw new Error(`Uninstall failed: ${pluginId}`);
      }
      await get().loadInstalled();
      await get().loadPending();
      await get().searchMarket(get().query);
      invalidatePluginOperations(pluginId);
      set((prev) => ({
        confirmUninstallId: null,
        capabilityLoadingId:
          prev.capabilityLoadingId === pluginId
            ? null
            : prev.capabilityLoadingId,
        configLoadingId:
          prev.configLoadingId === pluginId ? null : prev.configLoadingId,
        capabilityStates: withoutPluginKey(prev.capabilityStates, pluginId),
        capabilityErrors: withoutPluginKey(prev.capabilityErrors, pluginId),
        configStates: withoutPluginKey(prev.configStates, pluginId),
        configErrors: withoutPluginKey(prev.configErrors, pluginId),
      }));
    } catch (err) {
      handleClientError(err, { module: "stores:plugins", action: "uninstall" });
      set({ error: err instanceof Error ? err.message : String(err) });
      throw err;
    } finally {
      set({ operatingId: null });
    }
  },

  getPluginDetail: async (pluginId) => {
    const requestId = ++detailRequestSeq;
    set({ error: null });
    try {
      const detail = await pluginMarketplaceService.getPluginDetail(pluginId);
      if (requestId !== detailRequestSeq) return;
      if (!detail?.plugin) {
        set({
          error: `插件 "${pluginId}" 详情未找到`,
          selectedPlugin: null,
          selectedPluginVersions: [],
          showDetail: false,
        });
        return;
      }
      set({
        selectedPlugin: detail.plugin,
        selectedPluginVersions: detail.versions || [],
        showDetail: true,
      });
    } catch (err) {
      if (requestId !== detailRequestSeq) return;
      handleClientError(err, {
        module: "stores:plugins",
        action: "getPluginDetail",
      });
      set({ error: String(err) });
    }
  },

  loadCapabilities: async (pluginId) => {
    const token = ++capabilityOpSeq;
    capabilityOpTokens.set(pluginId, token);
    set((prev) => ({
      capabilityLoadingId: pluginId,
      capabilityLoadingIds: { ...prev.capabilityLoadingIds, [pluginId]: true },
      error: null,
      capabilityErrors: withoutPluginKey(prev.capabilityErrors, pluginId),
    }));
    try {
      const state = await pluginMarketplaceService.getCapabilities(pluginId);
      if (capabilityOpTokens.get(pluginId) !== token) return;
      set((prev) => ({
        capabilityStates: { ...prev.capabilityStates, [pluginId]: state },
        capabilityErrors: withoutPluginKey(prev.capabilityErrors, pluginId),
      }));
    } catch (err) {
      if (capabilityOpTokens.get(pluginId) !== token) return;
      handleClientError(err, {
        module: "stores:plugins",
        action: "loadCapabilities",
        meta: { pluginId },
      });
      const message = String(err);
      set((prev) => ({
        error: message,
        capabilityErrors: {
          ...prev.capabilityErrors,
          [pluginId]: message,
        },
      }));
    } finally {
      if (capabilityOpTokens.get(pluginId) === token) {
        capabilityOpTokens.delete(pluginId);
        set((prev) => {
          const next = { ...prev.capabilityLoadingIds };
          delete next[pluginId];
          return {
            capabilityLoadingIds: next,
            ...(prev.capabilityLoadingId === pluginId
              ? { capabilityLoadingId: null }
              : {}),
          };
        });
      }
    }
  },

  saveCapabilities: async (pluginId, granted) => {
    const token = ++capabilityOpSeq;
    capabilityOpTokens.set(pluginId, token);
    set((prev) => ({
      capabilityLoadingId: pluginId,
      capabilityLoadingIds: { ...prev.capabilityLoadingIds, [pluginId]: true },
      error: null,
    }));
    try {
      const state = await pluginMarketplaceService.setCapabilities(
        pluginId,
        granted,
      );
      if (capabilityOpTokens.get(pluginId) !== token) return false;
      set((prev) => ({
        capabilityStates: { ...prev.capabilityStates, [pluginId]: state },
      }));
      return true;
    } catch (err) {
      if (capabilityOpTokens.get(pluginId) !== token) return false;
      handleClientError(err, {
        module: "stores:plugins",
        action: "saveCapabilities",
        meta: { pluginId },
      });
      set({ error: err instanceof Error ? err.message : String(err) });
      return false;
    } finally {
      if (capabilityOpTokens.get(pluginId) === token) {
        capabilityOpTokens.delete(pluginId);
        set((prev) => {
          const next = { ...prev.capabilityLoadingIds };
          delete next[pluginId];
          return {
            capabilityLoadingIds: next,
            ...(prev.capabilityLoadingId === pluginId
              ? { capabilityLoadingId: null }
              : {}),
          };
        });
      }
    }
  },

  loadConfig: async (pluginId) => {
    const loadToken = ++configLoadSeq;
    configLoadTokens.set(pluginId, loadToken);
    const opToken = ++configOpSeq;
    configOpTokens.set(pluginId, opToken);
    set((prev) => ({
      configLoadingId: pluginId,
      configLoadingIds: { ...prev.configLoadingIds, [pluginId]: true },
      error: null,
      configErrors: withoutPluginKey(prev.configErrors, pluginId),
    }));
    try {
      const view = await pluginMarketplaceService.getConfig(pluginId);
      if (configOpTokens.get(pluginId) !== opToken) return;
      set((prev) => ({
        configStates: { ...prev.configStates, [pluginId]: view },
        configErrors: withoutPluginKey(prev.configErrors, pluginId),
      }));
    } catch (err) {
      if (configOpTokens.get(pluginId) !== opToken) return;
      handleClientError(err, {
        module: "stores:plugins",
        action: "loadConfig",
        meta: { pluginId },
      });
      const message = err instanceof Error ? err.message : String(err);
      set((prev) => ({
        error: message,
        configErrors: { ...prev.configErrors, [pluginId]: message },
      }));
    } finally {
      if (configLoadTokens.get(pluginId) === loadToken) {
        configLoadTokens.delete(pluginId);
        set((prev) => {
          const next = { ...prev.configLoadingIds };
          delete next[pluginId];
          return {
            configLoadingIds: next,
            ...(prev.configLoadingId === pluginId
              ? { configLoadingId: null }
              : {}),
          };
        });
      }
      if (configOpTokens.get(pluginId) === opToken) {
        configOpTokens.delete(pluginId);
      }
    }
  },

  saveConfig: async (pluginId, values) => {
    const saveToken = ++saveConfigSeq;
    saveConfigTokens.set(pluginId, saveToken);
    const opToken = ++configOpSeq;
    configOpTokens.set(pluginId, opToken);
    set((prev) => ({
      configSavingId: pluginId,
      configSavingIds: { ...prev.configSavingIds, [pluginId]: true },
      error: null,
    }));
    try {
      const view = await pluginMarketplaceService.setConfig(pluginId, values);
      if (configOpTokens.get(pluginId) !== opToken) return false;
      set((prev) => ({
        configStates: { ...prev.configStates, [pluginId]: view },
      }));
      return true;
    } catch (err) {
      if (configOpTokens.get(pluginId) !== opToken) return false;
      handleClientError(err, {
        module: "stores:plugins",
        action: "saveConfig",
        meta: { pluginId },
      });
      set({ error: err instanceof Error ? err.message : String(err) });
      return false;
    } finally {
      if (saveConfigTokens.get(pluginId) === saveToken) {
        saveConfigTokens.delete(pluginId);
        set((prev) => {
          const next = { ...prev.configSavingIds };
          delete next[pluginId];
          return {
            configSavingIds: next,
            ...(prev.configSavingId === pluginId
              ? { configSavingId: null }
              : {}),
          };
        });
      }
      if (configOpTokens.get(pluginId) === opToken) {
        configOpTokens.delete(pluginId);
      }
    }
  },

  setQuery: (query) => set({ query, page: 1 }),
  clearError: () => set({ error: null }),
  closeDetail: () => {
    // issue #2206：使在途详情请求失效，迟到响应不得重新打开弹窗
    detailRequestSeq += 1;
    set({
      showDetail: false,
      selectedPlugin: null,
      selectedPluginVersions: [],
    });
  },
  promptUninstall: (pluginId) => set({ confirmUninstallId: pluginId }),
  cancelUninstall: () => set({ confirmUninstallId: null }),
  setPage: async (page) => {
    const next = Number.isFinite(page) ? Math.max(1, Math.floor(page)) : 1;
    set({ page: next, error: null });
    await get().searchMarket(get().query);
  },

  isInstalled: (name) =>
    get().installedPlugins.some(
      (p) =>
        p.name === name || p.id === name || pluginPathMatchesName(p.path, name),
    ),
}));
