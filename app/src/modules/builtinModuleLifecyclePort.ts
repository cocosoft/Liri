/**
 * A6-4-4：内置模块生命周期执行端口（由组合根注入 PluginHost 实现）
 *
 * 目的：把「已切换批次」模块的 `onReady`/`onDestroy` 执行权交给 PluginHost
 * （经 `BuiltinModulePluginAdapter` 映射为 activate/destroy），而不让
 * `app/src/modules` 反向 import `app/src/plugins`（避免成环）。
 *
 * 未注入提供者（`null`）⇒ 调用方走旧入口（直接 descriptor 钩子），保留开关回退。
 */
import type { UnifiedLifecycleDescriptor } from './lifecycleDescriptor';

export interface BuiltinModuleLifecyclePort {
  /** 激活内置模块（PluginHost 侧完成注册/生命周期；失败由实现方/调用方按隔离语义处理） */
  activate(descriptor: UnifiedLifecycleDescriptor): Promise<void>;
  /** 注销内置模块（PluginHost 侧释放 disposer/调用 destroy） */
  deactivate(moduleId: string): Promise<void>;
}

let port: BuiltinModuleLifecyclePort | null = null;

/** 注入/清空生命周期端口（传 null 表示回退旧入口；测试可复位） */
export function registerBuiltinModuleLifecyclePort(
  next: BuiltinModuleLifecyclePort | null
): void {
  port = next;
}

/** 解析当前生命周期端口（未注入返回 null） */
export function resolveBuiltinModuleLifecyclePort(): BuiltinModuleLifecyclePort | null {
  return port;
}
