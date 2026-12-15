/**
 * A6-4-4：PluginHost 内置模块生命周期端口实现（app 组合根装配）
 *
 * 将 `ModuleRegistry` 中已切换批次模块的 `onReady`/`onDestroy` 执行，
 * 经 `BuiltinModulePluginAdapter` 适配为 SDK 插件后交给 `PluginHost` 管理
 * （`registerPluginFromSDK` / `unregisterPluginFromSDK`）。
 */
import type { PluginHost } from '@openliri/plugins/host/PluginHost';
import {
  toBuiltinModulePlugin,
  type BuiltinModuleDescriptor,
} from '@openliri/plugins/core/BuiltinModulePluginAdapter';
import {
  registerBuiltinModuleLifecyclePort,
  type BuiltinModuleLifecyclePort,
  type UnifiedLifecycleDescriptor,
} from '@modules/modules';

function toAdapterDescriptor(
  descriptor: UnifiedLifecycleDescriptor
): BuiltinModuleDescriptor {
  const adapted: BuiltinModuleDescriptor = {
    id: descriptor.id,
    displayName: descriptor.displayName,
    version: descriptor.version,
    dependencies: descriptor.dependencies,
    optionalDependencies: descriptor.optionalDependencies,
  };
  if (descriptor.inject) adapted.inject = descriptor.inject;
  if (descriptor.injectOptional) {
    adapted.injectOptional = descriptor.injectOptional;
  }
  if (descriptor.provides) adapted.provides = descriptor.provides;
  if (descriptor.onReady) adapted.onReady = descriptor.onReady;
  if (descriptor.onDestroy) adapted.onDestroy = descriptor.onDestroy;
  if (descriptor.onDispose) adapted.onDispose = descriptor.onDispose;
  return adapted;
}

/** 构造绑定到指定 PluginHost 的生命周期端口 */
export function createPluginHostBuiltinModuleLifecyclePort(
  host: PluginHost
): BuiltinModuleLifecyclePort {
  return {
    async activate(descriptor) {
      await host.registerPluginFromSDK(
        toBuiltinModulePlugin(toAdapterDescriptor(descriptor))
      );
    },
    async deactivate(moduleId) {
      await host.unregisterPluginFromSDK(moduleId);
    },
  };
}

/** 将全局生命周期端口装配到指定 PluginHost（重复调用以最后一次为准） */
export function registerPluginHostBuiltinModuleLifecyclePort(
  host: PluginHost
): void {
  registerBuiltinModuleLifecyclePort(
    createPluginHostBuiltinModuleLifecyclePort(host)
  );
}
