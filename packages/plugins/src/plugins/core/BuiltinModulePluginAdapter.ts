/**
 * 内置模块插件适配器（A6-4-1）
 *
 * 将模块侧的统一生命周期描述符（与 app `UnifiedLifecycleDescriptor` 结构兼容）
 * 适配为 `PluginHost.registerPluginFromSDK()` 可消费的 SDK `Plugin`。
 *
 * 边界（见 `.trae/specs/a6-4-plugin-host-module-adapter-20261215.md`）：
 * - 纯映射，不做调度、不注册、不触碰全局单例；包内不反向 import app；
 * - 生命周期映射：`onReady → activate`、`onDestroy → destroy`、
 *   `onDispose → context.onDispose`（由宿主 LIFO 释放）；
 * - `onLoad` 不接线（A4-1 结论）；兼容字段 `initialize`/`destroy` 不进入新契约。
 */
import { createPlugin, type Plugin } from '@modules/plugin-sdk';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('plugins:core:builtin-module-adapter');

/** 内置模块描述符（结构兼容 app `UnifiedLifecycleDescriptor`，并带展示元数据） */
export interface BuiltinModuleDescriptor {
  id: string;
  displayName: string;
  version: string;
  description?: string;
  category?: string;
  dependencies: readonly string[];
  optionalDependencies: readonly string[];
  inject?: readonly string[];
  injectOptional?: readonly string[];
  provides?: readonly string[];
  onLoad?: () => Promise<void> | void;
  onReady?: () => Promise<void> | void;
  onDestroy?: () => Promise<void> | void;
  onDispose?: () => Promise<void> | void;
}

/**
 * 克隆内置模块描述符（数组浅拷贝，避免影子登记与调用方共享引用）
 */
export function cloneBuiltinModuleDescriptor(
  descriptor: BuiltinModuleDescriptor
): BuiltinModuleDescriptor {
  const clone: BuiltinModuleDescriptor = {
    id: descriptor.id,
    displayName: descriptor.displayName,
    version: descriptor.version,
    dependencies: [...descriptor.dependencies],
    optionalDependencies: [...descriptor.optionalDependencies],
  };
  if (descriptor.description !== undefined) {
    clone.description = descriptor.description;
  }
  if (descriptor.category !== undefined) clone.category = descriptor.category;
  if (descriptor.inject) clone.inject = [...descriptor.inject];
  if (descriptor.injectOptional) {
    clone.injectOptional = [...descriptor.injectOptional];
  }
  if (descriptor.provides) clone.provides = [...descriptor.provides];
  if (descriptor.onLoad) clone.onLoad = descriptor.onLoad;
  if (descriptor.onReady) clone.onReady = descriptor.onReady;
  if (descriptor.onDestroy) clone.onDestroy = descriptor.onDestroy;
  if (descriptor.onDispose) clone.onDispose = descriptor.onDispose;
  return clone;
}

/**
 * 将内置模块描述符适配为 SDK 插件
 *
 * 仅透传声明式依赖/服务与 A4 约定的生命周期钩子；`onLoad` 保留在描述符上但不接线。
 */
export function toBuiltinModulePlugin(
  descriptor: BuiltinModuleDescriptor
): Plugin {
  return createPlugin({
    id: descriptor.id,
    name: descriptor.displayName,
    version: descriptor.version,
    description: descriptor.description ?? `Built-in module: ${descriptor.id}`,
    author: 'Liri built-in',
    tags: ['builtin', 'module'],
    category: descriptor.category ?? 'module',
    dependencies: [...descriptor.dependencies],
    optionalDependencies: [...descriptor.optionalDependencies],
    ...(descriptor.inject ? { inject: [...descriptor.inject] } : {}),
    ...(descriptor.injectOptional
      ? { injectOptional: [...descriptor.injectOptional] }
      : {}),
    ...(descriptor.provides ? { provides: [...descriptor.provides] } : {}),
    activate: async (context) => {
      if (descriptor.onDispose) {
        const dispose = descriptor.onDispose;
        context.onDispose?.(() => dispose());
      }
      if (!descriptor.onReady) return;
      try {
        await descriptor.onReady();
      } catch (error) {
        // A6-4-4（已确认语义）：保持模块现网失败隔离 —— 记录 warning 后继续，
        // 不阻断启动/注册；不影响 PluginHost 第三方插件 fail-fast 路径。
        logger.warn(
          `Built-in module ${descriptor.id} onReady failed (isolated)`,
          { error: error instanceof Error ? error.message : String(error) }
        );
      }
    },
    destroy: async () => {
      if (!descriptor.onDestroy) return;
      try {
        await descriptor.onDestroy();
      } catch (error) {
        // A6-4-4（已确认语义）：onDestroy 失败仅告警，继续宿主注销/清理流程。
        logger.warn(
          `Built-in module ${descriptor.id} onDestroy failed (isolated)`,
          { error: error instanceof Error ? error.message : String(error) }
        );
      }
    },
  });
}
