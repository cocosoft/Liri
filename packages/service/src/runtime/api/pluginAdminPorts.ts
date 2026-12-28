// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * 插件管理 —— **服务层端口**（C1「口径 C」：`plugins` 域；2026-09-30 台账 D-92）
 *
 * **为什么需要**：`infrastructure/http/handlers/` 下 3 个文件共 **13 处**动态导入 app 层
 * `@modules/plugins` / `@modules/plugins/marketplace` / `@modules/plugins/categories/PluginCategories`
 * （`service → app` 跨层引用，仅 `R00-003` 可见），涉及 `NpmDistributor` · `pluginMarketplace` ·
 * `pluginSystem` · `PLUGIN_CATEGORIES` 四个对象、**13 个方法**。按 D-89/D-91 先例（`skills` 域）：
 * **服务层声明端口（本文件）+ `CoreAPI` 只加 1 个取用方法**，app 对象引用与实例化**内聚在 `CoreAPIImpl`**。
 *
 * ⚠️ 端口**禁止引用 app 类型**（`R00-001` 连类型导入也计）：返回 app 对象处用 `unknown`，
 * 仅**调用方实际读取字段**的结果才给**最小投影 DTO**（本文件仅 2 处：安装结果 / 加载结果）。
 */

/**
 * 插件安装结果（调用方读取 `success` / `error` / `name` / `version`）
 * `success` 定**必填**：原代码 `if (!installResult.success)` 直接使用，无 `?.`/`??` 回退 ⇒ 据实定必填。
 */
export interface PluginInstallResultDto {
  success: boolean;
  error?: string | undefined;
  name?: string | undefined;
  version?: string | undefined;
  path?: string | undefined;
}

/**
 * 插件加载结果（调用方只读 `success`）
 * `success` 定**必填**：原代码 `loaded = loadResult.success`（`loaded: boolean`）⇒ 据此定必填。
 */
export interface PluginLoadResultDto {
  success: boolean;
  error?: string;
}

/**
 * 插件**能力状态**（市场页勾选授权用，2026-10-25）。
 *
 * 每个字段都是调用方（handler / 前端）**实际读取**的最小投影；不含 app 类型。
 */
export interface PluginCapabilityStateDto {
  pluginId: string;
  /** 清单声明的能力（未声明 ⇒ 旧清单默认 `['tools']`） */
  declared: string[];
  /** 已授权（env 与市场 UI 写入的文件取并集） */
  granted: string[];
  /** 声明了但未授权（fail-closed 的直接原因） */
  missing: string[];
  /** 声明了但尚未实现（如 `events`） */
  unimplemented: string[];
  /** 当前**可授权**的能力（= 已实现） */
  available: string[];
  /** 授权门控是否已生效（env 或文件任一非空） */
  enforced: boolean;
}

/** 单个配置项（`plugins/utils/pluginConfigValues` 的 `PluginConfigItemView` 的同形投影） */
export interface PluginConfigItemDto {
  key: string;
  type: string;
  label: string;
  description?: string;
  required: boolean;
  default?: unknown;
  options?: Array<{ label: string; value: string }>;
  /** 当前生效值：已存储优先，否则 schema 默认 */
  value: unknown;
  /** 是否被显式写入过（区别于"只是默认值"） */
  isSet: boolean;
}

/** 某插件的配置视图：`items` 来自清单 schema（未声明 ⇒ 空），`values` 为已存储键值 */
export interface PluginConfigDto {
  pluginId: string;
  items: PluginConfigItemDto[];
  values: Record<string, unknown>;
}

/** 插件管理端口（15 个方法 = 3 个 handler 文件的**实际调用面**，非 app 全量 API） */
export interface PluginAdminPort {
  // ---- 插件市场（`pluginMarketplace`）----
  searchMarket(params: {
    query: string;
    page: number;
    pageSize: number;
  }): Promise<unknown>;
  getMarketCategories(): Promise<unknown>;
  getMarketPlugin(pluginId: string): Promise<unknown>;
  getMarketPluginVersions(pluginId: string): Promise<unknown>;

  // ---- 插件系统（`pluginSystem`）----
  getPluginInfoList(): Promise<unknown>;
  /**
   * 读插件配置（schema 视图 + 已存储值）。
   *
   * 插件未加载或清单未声明 `configSchema` ⇒ `items` 为空（不臆造），`values` 仍如实返回。
   */
  getPluginConfig(pluginId: string): Promise<PluginConfigDto>;
  /**
   * 合并写入插件配置：**键存在性 + 类型 / 必填 / 范围**校验通过才落盘。
   *
   * 校验失败 ⇒ `ok:false` + `errors`（调用方映射 400），不静默成功。
   */
  setPluginConfig(
    pluginId: string,
    values: Record<string, unknown>
  ): Promise<
    { ok: true; config: PluginConfigDto } | { ok: false; errors: string[] }
  >;
  /**
   * 能力状态（声明 / 已授权 / 未实现 / 可授权）。
   *
   * 只读：未安装或清单缺失时 `declared` 为空（不臆造），并由 `enforced` 说明当前是否门控。
   */
  getPluginCapabilityState(pluginId: string): Promise<PluginCapabilityStateDto>;
  /** 覆盖某插件的授权集合（写 `<plugins 根>/capability-grants.json`；空数组 ⇒ 删除条目） */
  setPluginCapabilityGrants(
    pluginId: string,
    granted: string[]
  ): Promise<PluginCapabilityStateDto>;
  checkPendingSdkTimeouts(): Promise<void>;
  retryTimedOutPendingSdkPlugins(): Promise<void>;
  getPendingSdkPlugins(): Promise<unknown>;
  loadPlugin(pluginId: string): Promise<PluginLoadResultDto>;
  /** 停用 + 卸载（**合成一个方法**：原实现把两步包在**同一个** try/catch 内 ⇒ 保持同语义） */
  stopAndUnloadPlugin(pluginId: string): Promise<void>;

  // ---- npm 分发（`new NpmDistributor()`；原实现每次**新建实例** ⇒ 端口同样按调用新建）----
  /** 已安装包列表（调用方逐条读 `name` / `version` / `installedAt` ⇒ 最小投影 DTO 数组） */
  listInstalledPackages(): Promise<
    Array<{
      name?: string | undefined;
      version?: string | undefined;
      installedAt?: unknown;
    }>
  >;
  installPackage(packageName: string): Promise<PluginInstallResultDto>;
  /** 返回"是否已移除"布尔（原实现读作 `removed` 直接回给 `success`） */
  removePackage(packageName: string): Promise<boolean>;

  // ---- 分类常量（`PLUGIN_CATEGORIES`）----
  getPluginCategories(): Promise<
    Record<string, { capability?: unknown; description?: unknown }>
  >;
}
