/**
 * PluginManager - 插件管理器
 * 代理到 PluginSystem 的单例，消除双轨实现
 * 使用 DI 模式避免循环依赖（plugins/index.ts ↔ managers/PluginManager）
 */

import type { LoadedPlugin } from '../types';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('plugins:managers:PluginManager');

/**
 * 插件系统单例引用（DI 方式注入，避免循环依赖）
 */
let _pluginSystem: {
  loadPlugin(
    id: string
  ): Promise<import('../types/PluginTypes').PluginLoadResult>;
  getLoader(): {
    getAllPlugins(): LoadedPlugin[];
    getPlugin(id: string): LoadedPlugin | undefined;
    activatePlugin(
      id: string
    ): Promise<import('../types/PluginTypes').PluginLoadResult> | void;
    deactivatePlugin(
      id: string
    ): Promise<import('../types/PluginTypes').PluginLoadResult> | void;
    unloadPlugin(
      id: string
    ): Promise<import('../types/PluginTypes').PluginLoadResult> | void;
  };
} | null = null;

/**
 * 设置插件系统引用（在 index.ts 中初始化时调用）
 */
export function setPluginSystem(ps: typeof _pluginSystem): void {
  _pluginSystem = ps;
}

function getPS(): NonNullable<typeof _pluginSystem> {
  if (!_pluginSystem) {
    throw new Error(
      'PluginSystem not initialized. Call setPluginSystem() first.'
    );
  }
  return _pluginSystem;
}

/**
 * 插件管理器类
 */
export class PluginManager {
  private static instance: PluginManager;

  private constructor() {}

  /**
   * 获取单例实例
   */
  public static getInstance(): PluginManager {
    if (!PluginManager.instance) {
      PluginManager.instance = new PluginManager();
    }
    return PluginManager.instance;
  }

  /**
   * 加载插件
   */
  public async loadPlugin(pluginId: string): Promise<LoadedPlugin> {
    const result = await getPS().loadPlugin(pluginId);
    if (result.success && result.plugin) {
      return result.plugin;
    }
    throw new AppError(
      `Failed to load plugin: ${pluginId}`,
      ErrorCategory.EXECUTION,
      ErrorSeverity.HIGH,
      '1000'
    );
  }

  /**
   * 加载多个插件
   */
  public async loadPlugins(pluginIds: string[]): Promise<{
    enabled: LoadedPlugin[];
    disabled: LoadedPlugin[];
    errors: string[];
  }> {
    const enabled: LoadedPlugin[] = [];
    const disabled: LoadedPlugin[] = [];

    for (const id of pluginIds) {
      try {
        const result = await getPS().loadPlugin(id);
        if (result.success && result.plugin) {
          enabled.push(result.plugin);
        } else {
          disabled.push({ repository: id } as LoadedPlugin);
        }
      } catch {
        // @ignore-catch — 加载失败计入 disabled 列表（个别插件异常不阻塞批量加载）
        disabled.push({ repository: id } as LoadedPlugin);
      }
    }

    return { enabled, disabled, errors: [] };
  }

  /**
   * 获取所有插件
   */
  public getAllPlugins(): LoadedPlugin[] {
    return getPS().getLoader().getAllPlugins();
  }

  /**
   * 根据插件标识符获取插件
   */
  public getPlugin(pluginId: string): LoadedPlugin | undefined {
    return getPS().getLoader().getPlugin(pluginId);
  }

  /**
   * 启用插件
   */
  public async enablePlugin(pluginId: string): Promise<boolean> {
    try {
      const result = await getPS().getLoader().activatePlugin(pluginId);
      return result ? result.success === true : true;
    } catch {
      // @ignore-catch — 插件能力校验/卸载失败返回 false（失败由调用方提示，不抛错）
      return false;
    }
  }

  /**
   * 禁用插件
   */
  public async disablePlugin(pluginId: string): Promise<boolean> {
    try {
      const result = await getPS().getLoader().deactivatePlugin(pluginId);
      return result ? result.success === true : true;
    } catch {
      // @ignore-catch — 插件能力校验/卸载失败返回 false（失败由调用方提示，不抛错）
      return false;
    }
  }

  /**
   * 卸载插件
   */
  public async uninstallPlugin(pluginId: string): Promise<boolean> {
    try {
      const result = await getPS().getLoader().unloadPlugin(pluginId);
      return result ? result.success === true : true;
    } catch {
      // @ignore-catch — 插件能力校验/卸载失败返回 false（失败由调用方提示，不抛错）
      return false;
    }
  }

  /**
   * 检查插件是否存在
   */
  public hasPlugin(pluginId: string): boolean {
    return getPS().getLoader().getPlugin(pluginId) !== undefined;
  }

  /**
   * 重新加载插件（用于热加载）
   * 停用后重新加载并激活
   */
  public async reloadPlugin(pluginId: string): Promise<void> {
    const exists = this.hasPlugin(pluginId);
    if (!exists) return;

    // issue #2245：串行等待停用/卸载/加载/启用结果，避免竞态与假成功
    if (this.isPluginEnabled(pluginId)) {
      await this.disablePlugin(pluginId);
    }

    const unloaded = await this.uninstallPlugin(pluginId);
    if (!unloaded) {
      throw new Error(`Failed to unload plugin: ${pluginId}`);
    }

    await this.loadPlugin(pluginId);

    const enabled = await this.enablePlugin(pluginId);
    if (!enabled) {
      throw new Error(`Failed to enable plugin after reload: ${pluginId}`);
    }
  }

  /**
   * 检查插件是否启用
   */
  public isPluginEnabled(pluginId: string): boolean {
    const loader = getPS().getLoader();
    const plugin = loader.getPlugin(pluginId);
    if (!plugin) return false;
    return plugin.state === 'activated' || plugin.state === 'enabled';
  }

  /**
   * 清空所有插件
   */
  public clearPlugins(): void {
    const loader = getPS().getLoader();
    for (const p of loader.getAllPlugins()) {
      loader.unloadPlugin(p.id);
    }
  }

  /**
   * 获取启用的插件数量
   */
  public getEnabledPluginCount(): number {
    const loader = getPS().getLoader();
    return loader
      .getAllPlugins()
      .filter(
        (p) =>
          p.state === 'activated' ||
          p.state === 'enabled' ||
          p.state === 'loaded'
      ).length;
  }

  /**
   * 获取总插件数量
   */
  public getTotalPluginCount(): number {
    return getPS().getLoader().getAllPlugins().length;
  }
}
