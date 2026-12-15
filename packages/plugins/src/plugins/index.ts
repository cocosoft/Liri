// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * `@openliri/plugins` 运行时公共出口。
 *
 * 迁移范围（2026-12-08）：core / api / install / marketplace / provider / distribution /
 * hotload / host / management / managers / lifecycle / categories / channel / contracts /
 * types / utils。
 *
 * **不在本包**：`app/src/plugins/index.ts` 的装配层（端口实现 / 全局单例 `pluginSystem`）与
 * `bundled/` 第一方插件 —— 它们依赖 ToolManager / AI 适配器 / 具体工具实现。
 */

export { PluginHost } from './host/PluginHost';
export type {
  PluginHostPorts,
  BundledPluginMeta,
  BundledPluginProvider,
  SkillsPluginFallbackProvider,
  PythonPluginHandle,
  PythonPluginConfig,
  PythonPluginRuntimePort,
} from './host/pluginHostPorts';

export { PythonPluginAdapter } from './core/PythonPluginAdapter';
export type {
  PythonPluginAdapterConfig,
  PythonPluginState,
  PythonToolInfo,
  PythonSkillInfo,
} from './core/PythonPluginAdapter';
export type {
  PythonWorkerGuardFactory,
  PythonWorkerGuardOptions,
  PythonWorkerGuardPort,
  PythonWorkerBridgePort,
} from './core/pythonWorkerPort';

export type {
  PluginState,
  PluginType,
  PluginMetadata,
  PluginConfig,
  LoadedPlugin,
  PluginLoaderOptions,
  PluginLoadResult,
  PluginEventType,
  PluginEvent,
} from './types/PluginTypes';
export { default as PluginLoader } from './core/PluginLoader';
export { default as PluginRegistry } from './core/PluginRegistry';
export { default as PluginLifecycleManager } from './core/PluginLifecycleManager';
export { default as PluginDependencyManager } from './management/PluginDependencyManager';
export { default as PluginConfigManager } from './management/PluginConfigManager';
export { default as PluginEventSystem } from './core/PluginEventSystem';

export * from './distribution';

export { PluginSecurityScanner } from './utils/pluginSecurityScanner';
export type {
  SecurityIssue,
  SecurityScanResult,
  DangerPattern,
  RiskLevel,
} from './utils/pluginSecurityScanner';
export {
  validatePluginConfig,
  mergeWithDefaults,
} from './utils/pluginConfigSchema.js';
export type { PluginConfigSchema } from './utils/pluginConfigSchema.js';
export {
  buildPluginConfigView,
  extractPluginConfigSchema,
  validatePluginConfigPatch,
} from './utils/pluginConfigValues.js';
export type {
  PluginConfigItemView,
  PluginConfigPatchResult,
  PluginConfigView,
} from './utils/pluginConfigValues.js';
export { PluginManager } from './managers/PluginManager';

export {
  cloneBuiltinModuleDescriptor,
  toBuiltinModulePlugin,
} from './core/BuiltinModulePluginAdapter';
export type { BuiltinModuleDescriptor } from './core/BuiltinModulePluginAdapter';
