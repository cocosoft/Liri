/**
 * A6-4-1：模块定义 → 内置模块插件描述符投影（只读并行适配）
 *
 * 单一事实源仍是 `MODULE_DEFINITIONS`；经 A4 `fromModuleDefinition()` 投影出
 * 统一生命周期描述符，再交给 `@openliri/plugins` 的 `toBuiltinModulePlugin()`。
 *
 * 诚实边界：本文件当前**不接入启动路径**（`ModuleInitializer` / `ModuleRegistry` /
 * `PluginHost.initialize()` 均不调用），不改变模块调度归属与启动行为；供后续
 * A6-4-3（shadow 观察）/ A6-4-4（分批切权）消费。
 */
import type { Plugin } from '@modules/plugin-sdk';
import {
  toBuiltinModulePlugin,
  type BuiltinModuleDescriptor,
} from '@openliri/plugins/core/BuiltinModulePluginAdapter';
import { fromModuleDefinition } from './lifecycleDescriptor';
import {
  getModuleDefinition,
  MODULE_INITIALIZATION_ORDER,
} from './ModuleDefinitions';
import type { ModuleDefinition } from './moduleTypes';

/** 将模块定义投影为内置模块插件描述符 */
export function toBuiltinModuleDescriptor(
  definition: ModuleDefinition
): BuiltinModuleDescriptor {
  const lifecycle = fromModuleDefinition(definition);
  const descriptor: BuiltinModuleDescriptor = {
    id: lifecycle.id,
    displayName: lifecycle.displayName,
    version: lifecycle.version,
    description: definition.description,
    category: definition.pluginCapability ?? definition.category,
    dependencies: lifecycle.dependencies,
    optionalDependencies: lifecycle.optionalDependencies,
  };

  if (lifecycle.inject) descriptor.inject = lifecycle.inject;
  if (lifecycle.injectOptional) {
    descriptor.injectOptional = lifecycle.injectOptional;
  }
  if (lifecycle.provides) descriptor.provides = lifecycle.provides;
  if (lifecycle.onLoad) descriptor.onLoad = lifecycle.onLoad;
  if (lifecycle.onReady) descriptor.onReady = lifecycle.onReady;
  if (lifecycle.onDestroy) descriptor.onDestroy = lifecycle.onDestroy;
  if (lifecycle.onDispose) descriptor.onDispose = lifecycle.onDispose;

  return descriptor;
}

/** 按模块顺序投影全部内置模块描述符（默认使用唯一顺序 manifest） */
export function createBuiltinModuleDescriptors(
  order: readonly string[] = MODULE_INITIALIZATION_ORDER
): BuiltinModuleDescriptor[] {
  return order.map((id) => toBuiltinModuleDescriptor(getModuleDefinition(id)));
}

/** 按模块顺序投影全部内置模块插件（默认使用唯一顺序 manifest） */
export function createBuiltinModulePlugins(
  order: readonly string[] = MODULE_INITIALIZATION_ORDER
): Plugin[] {
  return createBuiltinModuleDescriptors(order).map((descriptor) =>
    toBuiltinModulePlugin(descriptor)
  );
}
