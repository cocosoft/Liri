import { httpLegacy as http } from "./httpClient";
import { ENDPOINTS } from "./endpoints";

/** 市场插件信息（后端 PluginMarketplace.MarketplacePlugin） */
export interface MarketplacePlugin {
  id: string;
  name: string;
  description: string;
  version: string;
  author: string;
  tags: string[];
  downloads: number;
  rating: number;
  updatedAt: string;
  repository?: string;
  homepage?: string;
  license?: string;
  /** 插件类型（PY-6：'python' 表示 Python 插件，市场页显示语言标签） */
  type?: string;
}

/** 已安装插件信息（后端 PluginSystem.getPluginInfoList 的 PluginInfo） */
export interface InstalledPlugin {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  tags: string[];
  category: string;
  installed: boolean;
  enabled: boolean;
  path?: string;
}

/** 响应式挂起插件（后端 PluginSystem.getPendingSdkPlugins 快照，4.4） */
export interface PendingPlugin {
  pluginId: string;
  pluginName: string;
  /** 缺失的必需注入服务（等待服务注册后自动激活） */
  missing: string[];
  createdAt: number;
  /** 挂起是否已超时（死锁防护，需手动重试或检查依赖） */
  timedOut: boolean;
  /** 挂起状态（经状态机映射，恒为 pending） */
  state: string;
}

export interface MarketplacePluginVersion {
  version: string;
  publishedAt: string;
  releaseNotes?: string;
}

export interface PluginMarketplaceSearchResult {
  plugins: MarketplacePlugin[];
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
}

/**
 * 插件能力状态（T25-08 P2，`GET/PUT /v1/plugins/marketplace/plugins/{id}/capabilities`）。
 *
 * `declared` 来自清单；`granted` 是**展示视角**（env 与 UI 写入的文件取并集）；
 * `available` 才是可以勾选的集合（未实现的能力在 `unimplemented` 里，不可勾选）。
 */
export interface PluginCapabilityState {
  pluginId: string;
  declared: string[];
  granted: string[];
  missing: string[];
  unimplemented: string[];
  available: string[];
  enforced: boolean;
}

/** 单个插件配置项（对应后端 PluginConfigItemView） */
export interface PluginConfigItem {
  key: string;
  type: "string" | "number" | "boolean" | "select" | "array" | "object";
  label: string;
  description?: string;
  required: boolean;
  default?: unknown;
  options?: Array<{ label: string; value: string }>;
  value: unknown;
  isSet: boolean;
}

/** 插件配置视图（GET/PUT config 响应，对应后端 PluginConfigView） */
export interface PluginConfigView {
  pluginId: string;
  items: PluginConfigItem[];
  values: Record<string, unknown>;
}

class PluginMarketplaceService {
  async search(params: {
    query?: string;
    page?: number;
    pageSize?: number;
  }): Promise<PluginMarketplaceSearchResult> {
    const queryParams: Record<string, unknown> = {};
    if (params.query) queryParams.query = params.query;
    if (params.page) queryParams.page = params.page;
    if (params.pageSize) queryParams.pageSize = params.pageSize;
    return http.get<PluginMarketplaceSearchResult>(
      ENDPOINTS.plugins.marketplaceSearch,
      { params: queryParams },
    );
  }

  async getCategories(): Promise<Array<{ name: string; count: number }>> {
    return http.get<Array<{ name: string; count: number }>>(
      ENDPOINTS.plugins.marketplaceCategories,
    );
  }

  async getInstalledPlugins(): Promise<InstalledPlugin[]> {
    return http.get<InstalledPlugin[]>(ENDPOINTS.plugins.marketplaceInstalled);
  }

  /** 获取响应式挂起的插件列表（inject 必需服务缺失等待中，4.4） */
  async getPendingPlugins(): Promise<PendingPlugin[]> {
    return http.get<PendingPlugin[]>(ENDPOINTS.plugins.marketplacePending);
  }

  async getPluginDetail(pluginId: string): Promise<{
    plugin: MarketplacePlugin | null;
    versions: MarketplacePluginVersion[];
  }> {
    return http.get<{
      plugin: MarketplacePlugin | null;
      versions: MarketplacePluginVersion[];
    }>(ENDPOINTS.plugins.marketplacePlugin(pluginId));
  }

  async install(pluginId: string): Promise<{
    success: boolean;
    name: string;
    version?: string;
    loaded?: boolean;
    loadError?: string;
  }> {
    return http.post<{
      success: boolean;
      name: string;
      version?: string;
      loaded?: boolean;
      loadError?: string;
    }>(ENDPOINTS.plugins.marketplacePluginInstall(pluginId));
  }

  async uninstall(pluginId: string): Promise<{
    success: boolean;
    name: string;
  }> {
    return http.post<{ success: boolean; name: string }>(
      ENDPOINTS.plugins.marketplacePluginUninstall(pluginId),
    );
  }

  /** T25-08 P2：能力状态（声明 / 已授权 / 未实现 / 可授权） */
  async getCapabilities(pluginId: string): Promise<PluginCapabilityState> {
    return http.get<PluginCapabilityState>(
      ENDPOINTS.plugins.marketplacePluginCapabilities(pluginId),
    );
  }

  /** T25-08 P2：覆盖该插件的授权集合（空数组 = 收回全部） */
  async setCapabilities(
    pluginId: string,
    granted: string[],
  ): Promise<PluginCapabilityState> {
    return http.put<PluginCapabilityState>(
      ENDPOINTS.plugins.marketplacePluginCapabilities(pluginId),
      { granted },
    );
  }

  /** 读取插件配置项视图（未声明 configSchema ⇒ items 为空） */
  async getConfig(pluginId: string): Promise<PluginConfigView> {
    return http.get<PluginConfigView>(
      ENDPOINTS.plugins.marketplacePluginConfig(pluginId),
    );
  }

  /** 合并写入插件配置项（后端校验失败返回 400，httpLegacy 会抛错） */
  async setConfig(
    pluginId: string,
    values: Record<string, unknown>,
  ): Promise<PluginConfigView> {
    return http.put<PluginConfigView>(
      ENDPOINTS.plugins.marketplacePluginConfig(pluginId),
      { values },
    );
  }
}

export const pluginMarketplaceService = new PluginMarketplaceService();
