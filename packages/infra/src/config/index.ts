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
 * 配置系统入口
 * 提供配置管理的统一接口
 */

export {
  ConfigManager,
  ConfigWriteRefusedError,
  configManager,
  getConfigManager,
  setConfigManagerForTest,
} from './ConfigManager.js';

export { ConfigValidator } from './ConfigValidator.js';

export {
  RUNTIME_CONFIG_DEFINITIONS,
  getRuntimeConfig,
  getRuntimeConfigDefinition,
  getRuntimeConfigRegistrySnapshot,
  isRegisteredRuntimeConfigEnvVar,
  listRuntimeConfigDefinitions,
} from './runtimeConfigRegistry.js';
export type {
  RuntimeConfigKeyDefinition,
  RuntimeConfigReadOptions,
  RuntimeConfigValueType,
} from './runtimeConfigRegistry.js';

export {
  CONFIG_FILE_OWNERS,
  getConfigFileOwner,
  getConfigOwnershipSnapshot,
  getRuntimeConfigKeyOwner,
  listConfigFileOwners,
} from './configOwnership.js';
export type {
  ConfigFileContractRole,
  ConfigFileOwner,
  RuntimeConfigKeyOwnership,
} from './configOwnership.js';

// 导出环境变量注入
export { injectTrustedWorkspaceFromEnv } from './envInject.js';

export type {
  GlobalConfig,
  ProjectConfig,
  ConfigStats,
  ConfigValidationRule,
  GlobalConfigKey,
  ProjectConfigKey,
  NotificationChannel,
  EditorMode,
  DiffTool,
  AIConfig,
  TokenEstimatorConfig,
  ChannelsConfig,
  ChannelInboundConfig,
  VfsConfig,
  VfsMountConfigEntry,
} from './types.js';

export {
  createDefaultGlobalConfig,
  DEFAULT_PROJECT_CONFIG,
  GLOBAL_CONFIG_KEYS,
  PROJECT_CONFIG_KEYS,
  ConfigSource,
} from './types.js';

// 导出 ConfigLoader
export { ConfigLoader, configLoader } from './loader/ConfigLoader.js';

export type {
  ConfigSource as LoaderConfigSource,
  ConfigFormat,
  ConfigLoadResult,
  ConfigChangeCallback,
  IConfigLoader,
} from './loader/ConfigLoader.js';

// 导出 HotReloader
export { HotReloader, hotReloader } from './hotreload/HotReloader.js';

export type {
  ReloadStrategy,
  ReloadEvent,
  ReloadResult,
  ReloadListener,
  ReloadErrorListener,
  HotReloadConfig,
} from './hotreload/HotReloader.js';

// 导出 VersionController
export {
  VersionController,
  versionController,
} from './version/VersionController.js';

export type {
  ConfigSnapshot,
  ConfigDiff,
  VersionInfo,
} from './version/VersionController.js';

// 导出统一配置管理器
export {
  UnifiedConfigManager,
  getUnifiedConfigManager,
  resetUnifiedConfigManager,
  SETTING_SOURCES,
  getSettingSourceName,
  getSourceDisplayName,
} from './UnifiedConfigManager.js';

export type {
  SettingSource,
  EditableSettingSource,
} from './UnifiedConfigManager.js';

// 导出多源设置管理
export {
  MultiSourceSettingsManager,
  getMultiSourceSettingsManager,
} from './settings/index.js';

export {
  loadUserSettings,
  saveUserSettings,
  updateUserSettings,
  deleteUserSetting,
  getUserSettingsPath,
  PROJECTS_DIRECTORY_SETTING_KEY,
} from './settings/userSettings.js';

export {
  loadProjectSettings,
  saveProjectSettings,
  updateProjectSettings,
  getProjectSettingsPath,
} from './settings/projectSettings.js';

// 2026-11-05：按项目的「自主执行」开关（`autonomy.projects`；**缺省关**、显式 true 才开）
export {
  PROJECT_AUTONOMY_CONFIG_KEY,
  readProjectAutonomyMap,
  isProjectAutonomyEnabled,
  setProjectAutonomyEnabled,
} from './projectAutonomy.js';
export type {
  ProjectAutonomyEntry,
  ProjectAutonomyMap,
} from './projectAutonomy.js';

// 2026-11-03：自主执行运行预算（`autonomy.limits`；默认放宽 + 可调）
export {
  AUTONOMY_LIMITS_CONFIG_KEY,
  DEFAULT_AUTONOMY_LIMITS,
  readAutonomyLimits,
  setAutonomyLimits,
} from './autonomyLimits.js';
export type { AutonomyLimits } from './autonomyLimits.js';

export {
  loadLocalSettings,
  saveLocalSettings,
  updateLocalSettings,
  getLocalSettingsPath,
} from './settings/localSettings.js';

export {
  loadManagedFileSettings,
  loadPolicySettings,
  isPolicySettingsAvailable,
  getManagedSettingsDir,
  getManagedSettingsPath,
  getManagedDropInDir,
} from './settings/policySettings.js';

// 导出MDM设置管理
export {
  startMdmSettingsLoad,
  ensureMdmSettingsLoaded,
  getMdmSettings,
  getHkcuSettings,
  clearMdmSettingsCache,
  refreshMdmSettings,
  MDM_SUBPROCESS_TIMEOUT_MS,
  type MdmResult,
} from './settings/mdm/index.js';

// 导出安全环境变量管理
export {
  isProviderManagedEnvVar,
  isSafeEnvVar,
  isDangerousEnvVar,
  applySafeConfigEnvironmentVariables,
  applyProjectScopedEnvVariables,
  SAFE_MANAGED_ENV_VARS,
  DANGEROUS_SHELL_SETTINGS,
  TRUSTED_SETTING_SOURCES,
  type TrustedSettingSource,
} from './managedEnv.js';

// 导出运行时配置快照
export {
  setRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
  getRuntimeConfigSourceSnapshot,
  getRuntimeConfigSnapshotMetadata,
  clearRuntimeConfigSnapshot,
  hashRuntimeConfigValue,
  resolveRuntimeConfigCacheKey,
  registerRuntimeConfigWriteListener,
  notifyRuntimeConfigWriteListeners,
  createRuntimeConfigWriteNotification,
  setRuntimeConfigSnapshotRefreshHandler,
  getRuntimeConfigSnapshotRefreshHandler,
  loadPinnedRuntimeConfig,
  selectApplicableRuntimeConfig,
} from './RuntimeConfigSnapshot.js';

export type {
  RuntimeConfigSnapshotMetadata,
  RuntimeConfigSnapshotRefreshHandler,
  RuntimeConfigSnapshotRefreshParams,
  RuntimeConfigWriteNotification,
} from './RuntimeConfigSnapshot.js';

// 导出便捷函数
import { configManager } from './ConfigManager.js';
import type { GlobalConfig } from './types.js';
import { DEFAULT_TIMEZONE } from '../constants/common';
import { formatDateKey } from '../utils/common';

/**
 * 启用配置系统
 */
export function enableConfigs(): void {
  configManager.enableConfigs();
}

/**
 * 获取全局配置对象
 */
export function getGlobalConfig(): GlobalConfig {
  return configManager.getGlobalConfig();
}

/**
 * 获取全局配置对象（别名）
 */
export function getConfig(): GlobalConfig {
  return configManager.getGlobalConfig();
}

/**
 * 获取配置值
 */
export function getConfigValue<T = any>(key: string): T | undefined {
  return configManager.getConfigValue(key);
}

/**
 * 设置配置值
 */
export function setConfigValue<T = any>(key: string, value: T): void {
  configManager.setConfigValue(key, value);
}

/**
 * 重置配置为默认值
 */
export function resetConfigToDefaults(): void {
  configManager.resetConfig();
}

/** 解析应用级时区配置（config.timezone，缺省/非法回退 DEFAULT_TIMEZONE） */
export function resolveConfiguredTimeZone(): string {
  const configured = configManager.getConfigValue('timezone');
  if (typeof configured === 'string' && configured.trim()) {
    const tz = configured.trim();
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return tz;
    } catch {
      // @ignore-catch: 配置时区非法时回退默认时区
    }
  }
  return DEFAULT_TIMEZONE;
}

/** 当前应用时区下的日期 key（`YYYY-MM-DD`） */
export function formatApplicationDateKey(date: Date = new Date()): string {
  return formatDateKey(date, resolveConfiguredTimeZone());
}

// ==================== 企业版模块（从 enterprise/ 迁移） ====================
export * from './enterprise/index.js';

// 2026-08-29 R03-002 收敛：reloader / schema / checkpoint 统一出口
export { ConfigReloader, ConfigWatcher } from './ConfigReloader';
export type { ConfigReloadTarget } from './ConfigReloader';
export { ConfigDocGenerator } from './schema/ConfigDocGenerator';
export { configSchema } from './schema/ConfigSchema';
export {
  isCheckpointLogEnabled,
  refreshCheckpointLogConfig,
} from './settings/CheckpointLogConfig';
