/**
 * A4-3 / A4-4：模块侧统一生命周期调度查询单点（描述符驱动）
 *
 * 口径（见 `.trae/specs/a4-3-unified-lifecycle-batch-switch-20261215.md`、
 * `.trae/specs/a4-4-retire-legacy-schedule-entry-20261215.md`）：
 * - 调度声明单一事实源 = 定义层 `ModuleDefinition.schedule`（priority/loadMode/trigger）；
 * - 顺序 manifest = `MODULE_INITIALIZATION_ORDER`（`orderIndex` 为下标）；
 * - 运行时查询只读已注册描述符 `descriptor.schedule`，缺失 ⇒ fail-fast；
 * - A4-4-1 已摘除模块白名单与未切换回退分支：全部 70 个模块统一走描述符。
 * - 查询保持旧函数的过滤与相对顺序语义（同一队列，不拆分并发）。
 */
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
} from '@openliri/infra/error/types';
import {
  DynamicLoadMode,
  ModuleLoadPriority,
} from '@openliri/kernel/LazyModuleStrategy';
import {
  MODULE_DEFINITIONS,
  MODULE_INITIALIZATION_ORDER,
} from './ModuleDefinitions';
import type { ModuleScheduleDeclaration } from './moduleTypes';

/** 统一生命周期调度参数（描述符契约增量；类型复用内核枚举，不新造词汇） */
export interface ModuleScheduleMeta {
  priority: ModuleLoadPriority;
  loadMode: DynamicLoadMode;
  /** 全局顺序（= `MODULE_INITIALIZATION_ORDER` 下标） */
  orderIndex: number;
}

/** 描述符最小结构（避免与 lifecycleDescriptor 互相 import 成环） */
export interface ScheduleCarrier {
  schedule?: ModuleScheduleMeta;
}

export type DescriptorLookup = (
  moduleId: string
) => ScheduleCarrier | undefined;

/** 供一致性校验使用的最小定义结构（便于单测注入合成输入） */
export interface ScheduleDeclarationOwner {
  schedule?: ModuleScheduleDeclaration;
}

function scheduleError(
  code: string,
  message: string,
  context?: Record<string, unknown>
): AppError {
  return new AppError(
    message,
    ErrorCategory.VALIDATION,
    ErrorSeverity.HIGH,
    code,
    context
  );
}

/**
 * 调度声明投影：定义层 `ModuleDefinition.schedule` + 顺序 manifest 下标
 * → 描述符 `schedule`（不再读取旧 kernel 策略表；缺声明 / 不在顺序表 ⇒ fail-fast）
 */
export function projectModuleSchedule(moduleId: string): ModuleScheduleMeta {
  const definition = MODULE_DEFINITIONS[moduleId];
  if (!definition) {
    throw scheduleError(
      'MODULE_SCHEDULE_UNKNOWN_ID',
      `模块未在 MODULE_DEFINITIONS 中定义: ${moduleId}`,
      { moduleId }
    );
  }
  const declaration = definition.schedule;
  if (!declaration) {
    throw scheduleError(
      'MODULE_SCHEDULE_MISSING',
      `模块定义缺少 schedule 声明: ${moduleId}`,
      { moduleId }
    );
  }
  const orderIndex = MODULE_INITIALIZATION_ORDER.indexOf(moduleId);
  if (orderIndex < 0) {
    throw scheduleError(
      'MODULE_SCHEDULE_ORDER_MISSING',
      `模块未出现在 MODULE_INITIALIZATION_ORDER 中: ${moduleId}`,
      { moduleId }
    );
  }
  return {
    priority: declaration.priority,
    loadMode: declaration.loadMode ?? DynamicLoadMode.BATCH,
    orderIndex,
  };
}

/**
 * 校验定义表与顺序 manifest 的一致性与完整性：
 * - 顺序清单无重复；
 * - 每个定义都声明 `schedule` 且在顺序 manifest 中；
 * - 顺序 manifest 中每个 id 都有对应定义。
 * 违规 ⇒ fail-fast（启动期与单测共用；`validateScheduleDeclarations` 可注入合成输入）。
 */
export function validateScheduleDeclarations(
  definitions: Record<string, ScheduleDeclarationOwner>,
  order: readonly string[]
): void {
  const orderSeen = new Set<string>();
  for (const id of order) {
    if (orderSeen.has(id)) {
      throw scheduleError(
        'MODULE_SCHEDULE_DUPLICATE_ID',
        `顺序清单存在重复模块 id: ${id}`,
        { moduleId: id }
      );
    }
    orderSeen.add(id);
  }

  for (const [id, definition] of Object.entries(definitions)) {
    if (!definition?.schedule) {
      throw scheduleError(
        'MODULE_SCHEDULE_MISSING',
        `模块定义缺少 schedule 声明: ${id}`,
        { moduleId: id }
      );
    }
    if (!orderSeen.has(id)) {
      throw scheduleError(
        'MODULE_SCHEDULE_ORDER_MISSING',
        `模块未出现在 MODULE_INITIALIZATION_ORDER 中: ${id}`,
        { moduleId: id }
      );
    }
  }

  for (const id of order) {
    if (!definitions[id]) {
      throw scheduleError(
        'MODULE_SCHEDULE_UNKNOWN_ID',
        `顺序清单含未定义模块 id: ${id}`,
        { moduleId: id }
      );
    }
  }
}

/** 全量一致性校验（`registerAllModules()` 启动期调用） */
export function assertUnifiedScheduleConsistency(): void {
  validateScheduleDeclarations(MODULE_DEFINITIONS, MODULE_INITIALIZATION_ORDER);
}

/**
 * 解析模块生效调度参数：必须来自已注册描述符 `schedule`，缺失 ⇒ fail-fast
 */
export function resolveEffectiveSchedule(
  moduleId: string,
  descriptor?: ScheduleCarrier
): ModuleScheduleMeta {
  if (!MODULE_DEFINITIONS[moduleId]) {
    throw scheduleError(
      'MODULE_SCHEDULE_UNKNOWN_ID',
      `模块未在 MODULE_DEFINITIONS 中定义: ${moduleId}`,
      { moduleId }
    );
  }
  const schedule = descriptor?.schedule;
  if (!schedule) {
    throw scheduleError(
      'MODULE_SCHEDULE_MISSING',
      `模块缺少描述符 schedule: ${moduleId}`,
      { moduleId }
    );
  }
  return schedule;
}

/** 模块是否为 ON_DEMAND 加载模式（经描述符 schedule 判定） */
export function isOnDemandSchedule(
  moduleId: string,
  descriptor?: ScheduleCarrier
): boolean {
  return (
    resolveEffectiveSchedule(moduleId, descriptor).loadMode ===
    DynamicLoadMode.ON_DEMAND
  );
}

/** 统一初始化顺序（按生效 orderIndex 升序；与旧顺序表逐项等价） */
export function getInitializationOrderUnified(
  order: readonly string[],
  descriptors?: DescriptorLookup
): string[] {
  return order
    .map((id, index) => ({
      id,
      index,
      orderIndex: resolveEffectiveSchedule(id, descriptors?.(id)).orderIndex,
    }))
    .sort((a, b) => a.orderIndex - b.orderIndex || a.index - b.index)
    .map((item) => item.id);
}

/** 启动 eager 模块（CRITICAL；与 `getEssentialModuleIds` 语义一致） */
export function getEssentialModuleIdsUnified(
  order: readonly string[],
  descriptors?: DescriptorLookup
): string[] {
  return getInitializationOrderUnified(order, descriptors).filter(
    (id) =>
      resolveEffectiveSchedule(id, descriptors?.(id)).priority ===
      ModuleLoadPriority.CRITICAL
  );
}

/** 后台延迟批次模块（DEFERRED 且非 ON_DEMAND；与 `getDeferredModuleIds` 语义一致） */
export function getDeferredModuleIdsUnified(
  order: readonly string[],
  descriptors?: DescriptorLookup
): string[] {
  return getInitializationOrderUnified(order, descriptors).filter((id) => {
    const schedule = resolveEffectiveSchedule(id, descriptors?.(id));
    return (
      schedule.priority === ModuleLoadPriority.DEFERRED &&
      schedule.loadMode !== DynamicLoadMode.ON_DEMAND
    );
  });
}

/** 按需加载模块（DEFERRED + ON_DEMAND；与 `getOnDemandModuleIds` 语义一致） */
export function getOnDemandModuleIdsUnified(
  order: readonly string[],
  descriptors?: DescriptorLookup
): string[] {
  return getInitializationOrderUnified(order, descriptors).filter((id) => {
    const schedule = resolveEffectiveSchedule(id, descriptors?.(id));
    return (
      schedule.priority === ModuleLoadPriority.DEFERRED &&
      schedule.loadMode === DynamicLoadMode.ON_DEMAND
    );
  });
}

/** 销毁顺序（按生效 orderIndex 逆序；与旧 `[...order].reverse()` 语义一致） */
export function getDestroyOrderUnified(
  order: readonly string[],
  descriptors?: DescriptorLookup
): string[] {
  return getInitializationOrderUnified(order, descriptors).slice().reverse();
}
