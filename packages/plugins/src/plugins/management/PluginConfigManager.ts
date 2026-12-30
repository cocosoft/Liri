/**
 * 负责插件的配置管理、验证、存储和更新
 */

import { EventEmitter } from 'events';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { resolvePluginsConfigDir } from '@openliri/infra/environment';
import { PluginConfig } from '../types/PluginTypes';
import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('plugins:management:pluginConfigManager');

/*
 * 说明（2026-10-26，CS01 / 实现唯一性）：本类**不持有** config schema。
 * 插件配置的 schema 与校验唯一实现在 `plugins/utils/pluginConfigSchema.ts`
 * （`validatePluginConfig` / `mergeWithDefaults`，消费方 `commands/plugin-settings`）。
 * 此前这里的 `ConfigSchema` / `setSchema` / `getSchema` / `validateConfig` 全套**无任何调用者**
 * （生产与测试均为 0），却让 `setConfig` 看似"校验过"——实际 `schemas` 恒空、恒返回 valid，
 * 只多带一条无人读取的 warning。已删除，行为零变更（见台账 SAFETY-... 系列之外的
 * `PLUGIN-CONFIG-SCHEMA-HOLLOW`）。
 */
/**
 * 插件配置管理器
 */
export class PluginConfigManager extends EventEmitter {
  private configs: Map<string, PluginConfig> = new Map();
  /** 2026-08-06 新增：配置持久化文件（~/.pyapp/plugins/config/config.json） */
  private configFilePath = join(resolvePluginsConfigDir(), 'config.json');

  /**
   * 加载持久化配置（插件系统初始化时调用）
   * 2026-08-06 新增：配置落盘，重启不丢失
   */
  /** issue #2166：损坏配置文件先备份唯一 .corrupt，避免下次保存直接覆盖 */
  private backupCorruptConfig(): void {
    if (!existsSync(this.configFilePath)) return;
    let backupPath = `${this.configFilePath}.corrupt`;
    let suffix = 1;
    while (existsSync(backupPath)) {
      backupPath = `${this.configFilePath}.corrupt.${Date.now()}.${suffix++}`;
    }
    try {
      renameSync(this.configFilePath, backupPath);
      logger.warn('插件配置损坏，已备份原文件', { backupPath });
    } catch (error) {
      logger.error('备份损坏插件配置失败', { error });
    }
  }

  loadPersistedConfigs(): void {
    try {
      if (!existsSync(this.configFilePath)) return;
      const raw = readFileSync(this.configFilePath, 'utf-8');
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (parseError) {
        this.backupCorruptConfig();
        throw parseError;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        this.backupCorruptConfig();
        return;
      }
      let loaded = 0;
      for (const [pluginId, config] of Object.entries(
        parsed as Record<string, unknown>
      )) {
        if (
          !pluginId ||
          !config ||
          typeof config !== 'object' ||
          Array.isArray(config)
        ) {
          continue;
        }
        this.configs.set(pluginId, config as PluginConfig);
        loaded++;
      }
      logger.info(`Loaded persisted plugin configs: ${loaded}`);
    } catch (error) {
      logger.error('Failed to load persisted plugin configs', { error });
    }
  }

  /**
   * 持久化全部配置（setConfig 后调用）
   * 2026-08-06 新增：原子写盘
   */
  private persistConfigs(): void {
    try {
      const dir = resolvePluginsConfigDir();
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      const data = Object.fromEntries(this.configs.entries());
      const tmpPath = `${this.configFilePath}.tmp`;
      writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
      renameSync(tmpPath, this.configFilePath);
    } catch (error) {
      logger.error('Failed to persist plugin configs', { error });
      throw error;
    }
  }

  /**
   * 设置插件配置
   */
  setConfig(pluginId: string, config: PluginConfig): void {
    // 合并配置
    const hadPrevious = this.configs.has(pluginId);
    const previousConfig = this.configs.get(pluginId);
    const currentConfig = previousConfig || {};
    const mergedConfig = { ...currentConfig, ...config };

    this.configs.set(pluginId, mergedConfig);

    // 2026-08-06 新增：配置落盘持久化（失败回滚内存并向上抛出）
    try {
      this.persistConfigs();
    } catch (error) {
      if (hadPrevious && previousConfig) {
        this.configs.set(pluginId, previousConfig);
      } else {
        this.configs.delete(pluginId);
      }
      throw error;
    }

    this.emit('configUpdated', { pluginId, config: mergedConfig });

    logger.info(`✅ Config updated for plugin: ${pluginId}`);
  }

  /**
   * 获取插件配置
   */
  getConfig(pluginId: string): PluginConfig {
    // 只返回**已存储**的值：本类不做 schema 默认值合并（唯一实现在 `pluginConfigSchema.ts`）
    return { ...this.configs.get(pluginId) };
  }

  /**
   * 获取配置值
   */
  getConfigValue<T>(pluginId: string, key: string, defaultValue?: T): T {
    const config = this.getConfig(pluginId);

    if (config[key] !== undefined) {
      return config[key] as T;
    }

    return defaultValue as T;
  }

  /**
   * 设置配置值
   */
  setConfigValue(pluginId: string, key: string, value: unknown): void {
    const currentConfig = this.getConfig(pluginId);
    const newConfig = { ...currentConfig, [key]: value };

    this.setConfig(pluginId, newConfig);
  }

  /**
   * 重置插件配置
   */
  resetConfig(pluginId: string): void {
    const previousConfig = this.configs.get(pluginId);
    const hadPrevious = this.configs.has(pluginId);
    this.configs.delete(pluginId);

    // 2026-08-06 修复：重置后同步落盘，避免磁盘残留已删除配置
    try {
      this.persistConfigs();
    } catch (error) {
      if (hadPrevious && previousConfig) {
        this.configs.set(pluginId, previousConfig);
      }
      throw error;
    }

    this.emit('configReset', { pluginId });

    logger.info(`✅ Config reset for plugin: ${pluginId}`);
  }

  /**
   * 获取所有插件配置
   */
  getAllConfigs(): Map<string, PluginConfig> {
    // issue #2249：返回深拷贝，外部修改不得污染内部配置引用
    return new Map(
      [...this.configs.entries()].map(([id, config]) => [
        id,
        structuredClone(config),
      ])
    );
  }

  /**
   * 导出配置
   */
  exportConfigs(): Record<string, PluginConfig> {
    const result: Record<string, PluginConfig> = {};

    for (const [pluginId, config] of this.configs.entries()) {
      result[pluginId] = structuredClone(config);
    }

    return result;
  }

  /**
   * 导入配置
   */
  importConfigs(configs: Record<string, PluginConfig>): void {
    // issue #2249：形状校验 + 事务式导入（整体落盘失败回滚内存）
    if (!configs || typeof configs !== 'object' || Array.isArray(configs)) {
      throw new Error('configs must be an object');
    }
    const entries = Object.entries(configs);
    for (const [pluginId, config] of entries) {
      if (
        !pluginId ||
        !config ||
        typeof config !== 'object' ||
        Array.isArray(config)
      ) {
        throw new Error(`invalid config for plugin: ${pluginId}`);
      }
    }
    const previous = new Map(this.configs);
    const importedIds: string[] = [];
    try {
      for (const [pluginId, config] of entries) {
        this.configs.set(pluginId, {
          ...(this.configs.get(pluginId) || {}),
          ...structuredClone(config),
        });
        importedIds.push(pluginId);
      }
      this.persistConfigs();
    } catch (error) {
      this.configs = previous;
      throw error;
    }
    for (const pluginId of importedIds) {
      const stored = this.configs.get(pluginId);
      if (stored) {
        this.emit('configUpdated', {
          pluginId,
          config: structuredClone(stored),
        });
      }
    }
  }

  /**
   * 清理配置管理器
   */
  clear(): void {
    this.configs.clear();

    logger.info('✅ Plugin config manager cleared');
  }
}

export default PluginConfigManager;
