/**
 * A4-1：统一生命周期描述符契约（只读并行适配层）
 *
 * ADR-001 方案 1 的第 1/2 步：先把「模块」只读投影为统一生命周期描述符
 * （id/依赖 + 声明式服务 inject/provides + onReady/onDestroy/onDispose 钩子），
 * 供后续迁移到 PluginHost 统一调度时消费。
 *
 * 边界：
 * - A4-4：`schedule` 由定义层 `ModuleDefinition.schedule` + 顺序 manifest 投影；
 * - `initialize`/`destroy`（@deprecated 兼容字段）不写入新契约（A0-4 三选一结论）；
 * - 钩子字段按需保留，不主动执行、不改变时序。
 */
import type { ModuleDefinition } from './moduleTypes';
import {
  projectModuleSchedule,
  type ModuleScheduleMeta,
} from './unifiedLifecycleSchedule';

/** 统一生命周期描述符（模块 / 第一方插件迁移共同的目标形态） */
export interface UnifiedLifecycleDescriptor {
  id: string;
  displayName: string;
  version: string;
  /** 硬依赖（迁移统一为 id 列表） */
  dependencies: string[];
  optionalDependencies: string[];
  /** 声明式服务依赖（与 plugin-sdk `inject` / `injectOptional` 对齐） */
  inject?: string[];
  injectOptional?: string[];
  /** 声明式服务提供（与 plugin-sdk `provides` 对齐） */
  provides?: string[];
  /** 加载/就绪/销毁钩子（A4-0 驱动；onLoad 不接线，仅保留描述位） */
  onLoad?: () => Promise<void> | void;
  onReady?: () => Promise<void> | void;
  onDestroy?: () => Promise<void> | void;
  /** 释放语义（对齐 PluginHost onDispose） */
  onDispose?: () => Promise<void> | void;
  /** A4-3：调度参数（仅已切换批次模块携带；未切换模块保持 undefined） */
  schedule?: ModuleScheduleMeta;
}

/**
 * 从现有 `ModuleDefinition` 只读投影出统一描述符（数组浅拷贝，避免污染定义）
 */
export function fromModuleDefinition(
  definition: ModuleDefinition
): UnifiedLifecycleDescriptor {
  const descriptor: UnifiedLifecycleDescriptor = {
    id: definition.id,
    displayName: definition.displayName,
    version: definition.version,
    dependencies: [...definition.dependencies],
    optionalDependencies: [...definition.optionalDependencies],
  };
  if (definition.onLoad) descriptor.onLoad = definition.onLoad;
  if (definition.onReady) descriptor.onReady = definition.onReady;
  if (definition.onDestroy) descriptor.onDestroy = definition.onDestroy;
  // A4-4：调度参数由定义层 schedule 投影写入（真实模块定义全部声明 schedule；
  // 测试用合成定义可不带 schedule，此时描述符不携带调度参数，由查询侧 fail-fast）
  if (definition.schedule) {
    descriptor.schedule = { ...projectModuleSchedule(definition.id) };
  }
  return descriptor;
}

/** 批量投影（key = 模块 id） */
export function createLifecycleDescriptors(
  definitions: Record<string, ModuleDefinition>
): Map<string, UnifiedLifecycleDescriptor> {
  const result = new Map<string, UnifiedLifecycleDescriptor>();
  for (const definition of Object.values(definitions)) {
    result.set(definition.id, fromModuleDefinition(definition));
  }
  return result;
}
