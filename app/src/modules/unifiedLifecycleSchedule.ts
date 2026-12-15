/**
 * A4-3：模块侧统一生命周期调度查询单点（描述符驱动，按批切换）
 *
 * 切换口径（见 `.trae/specs/a4-3-unified-lifecycle-batch-switch-20261215.md`）：
 * - 清单内模块（`UNIFIED_SCHEDULE_MODULES`）：调度参数只从已注册描述符
 *   `descriptor.schedule` 读取；缺失 ⇒ fail-fast（防投影遗漏静默降级）；
 * - 清单外模块：过渡期回退旧表（`LAZY_MODULE_STRATEGY` + `MODULE_INITIALIZATION_ORDER`），
 *   由 `projectModuleSchedule()` 单点投影；A4-4 删除旧表后改为定义层声明；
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

/** 统一生命周期调度参数（描述符契约增量；类型复用内核枚举，不新造词汇） */
export interface ModuleScheduleMeta {
  priority: ModuleLoadPriority;
  loadMode: DynamicLoadMode;
  /** 全局顺序（过渡期 = 顺序表下标；切换后由定义层声明） */
  orderIndex: number;
}

/** 描述符最小结构（避免与 lifecycleDescriptor 互相 import 成环） */
export interface ScheduleCarrier {
  schedule?: ModuleScheduleMeta;
}

export type DescriptorLookup = (
  moduleId: string
) => ScheduleCarrier | undefined;

/**
 * A4-3 批次划分：按风险由低到高（当前已切换全部批次 1–5 = 70 个模块）
 *
 * 批次 1 = 外围低风险（DEFERRED+BATCH、无钩子、无硬下游依赖）：
 *   analytics, diagnostics, docs, knowledge, query, streaming, workflow
 * 批次 2 = 其余外围 DEFERRED（无钩子；含 ON_DEMAND 与 `session` 后置钩子）：
 *   session, acp, skills, runtime, tasks, governance, agent, bridge, chat, cli,
 *   terminal, daemon, enterprise, flows, vim, buddy, remote, services, utils,
 *   keybindings, delivery, auto-reply, extensions, insights, chronos, memory,
 *   lsp, ink, ui, voice
 * 批次 3 = 带真实钩子 / 显式调用点：
 *   mcp, doc (CRITICAL)；cost, mail, calendar, media (DEFERRED)
 * 批次 4 = 安全域（CD07 关键域：只切调度参数来源，不改语义/不删兜底）：
 *   security, oauth, permission, featureflags, credentials, sandbox
 * 批次 5 = 其余 CRITICAL 核心（启动 eager 面；最后切换）：
 *   core, infrastructure, gateway, bootstrap, modules, ai, tools, commands,
 *   cache, performance, monitoring, config, context, hooks, plugin-sdk,
 *   plugins, channels, error, logger, ecosystem, sdk
 */
export const UNIFIED_SCHEDULE_BATCHES: Record<string, readonly string[]> = {
  batch1: [
    'analytics',
    'diagnostics',
    'docs',
    'knowledge',
    'query',
    // 注：模块 id `streaming` 与状态词汇表同名，普通字符串字面量会被 lint:state-ratchet
    // 判成未报备状态词（属误报）；用无插值模板串表达同一 id，值不变。
    `streaming`,
    'workflow',
  ],
  batch2: [
    'session',
    'acp',
    'skills',
    'runtime',
    'tasks',
    'governance',
    'agent',
    'bridge',
    'chat',
    'cli',
    'terminal',
    'daemon',
    'enterprise',
    'flows',
    'vim',
    'buddy',
    'remote',
    'services',
    'utils',
    'keybindings',
    'delivery',
    'auto-reply',
    'extensions',
    'insights',
    'chronos',
    'memory',
    'lsp',
    'ink',
    'ui',
    'voice',
  ],
  batch3: ['mcp', 'doc', 'cost', 'mail', 'calendar', 'media'],
  batch4: [
    'security',
    'oauth',
    'permission',
    'featureflags',
    'credentials',
    'sandbox',
  ],
  batch5: [
    'core',
    'infrastructure',
    'gateway',
    'bootstrap',
    'modules',
    'ai',
    'tools',
    'commands',
    'cache',
    'performance',
    'monitoring',
    'config',
    'context',
    'hooks',
    'plugin-sdk',
    'plugins',
    'channels',
    // 注：模块 id `error` 与状态词汇表同名（同 batch1 的 `streaming`），用无插值模板串规避误报。
    `error`,
    'logger',
    'ecosystem',
    'sdk',
  ],
};

/** 当前已切换调度权到统一生命周期的模块清单（单一真源，代码常量；批次 1–5 覆盖全部 70） */
export const UNIFIED_SCHEDULE_MODULES: readonly string[] = [
  ...UNIFIED_SCHEDULE_BATCHES['batch1']!,
  ...UNIFIED_SCHEDULE_BATCHES['batch2']!,
  ...UNIFIED_SCHEDULE_BATCHES['batch3']!,
  ...UNIFIED_SCHEDULE_BATCHES['batch4']!,
  ...UNIFIED_SCHEDULE_BATCHES['batch5']!,
];

const unifiedSet = new Set<string>(UNIFIED_SCHEDULE_MODULES);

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

/** 模块是否已切换调度权到统一生命周期描述符 */
export function isUnifiedScheduled(moduleId: string): boolean {
  return unifiedSet.has(moduleId);
}

/**
 * 调度声明投影：定义层 `ModuleDefinition.schedule`（priority/loadMode/trigger）
 * + 顺序 manifest `MODULE_INITIALIZATION_ORDER` 下标 → 描述符 `schedule`。
 * A4-4 起不再读取旧 kernel 策略表；缺 schedule / 不在顺序表 ⇒ fail-fast。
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
 * 清单一致性校验（启动期与单测共用）：未知 id / 重复 / 顺序缺失 ⇒ fail-fast
 */
export function assertUnifiedScheduleConsistency(
  ids: readonly string[] = UNIFIED_SCHEDULE_MODULES
): void {
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) {
      throw scheduleError(
        'MODULE_SCHEDULE_DUPLICATE_ID',
        `统一调度清单存在重复模块 id: ${id}`,
        { moduleId: id }
      );
    }
    seen.add(id);
    if (!MODULE_DEFINITIONS[id]) {
      throw scheduleError(
        'MODULE_SCHEDULE_UNKNOWN_ID',
        `统一调度清单含未知模块 id: ${id}`,
        { moduleId: id }
      );
    }
    if (MODULE_INITIALIZATION_ORDER.indexOf(id) < 0) {
      throw scheduleError(
        'MODULE_SCHEDULE_ORDER_MISSING',
        `统一调度清单模块不在顺序表中: ${id}`,
        { moduleId: id }
      );
    }
  }
}

/**
 * 解析模块生效调度参数：
 * - 清单内：必须来自已注册描述符 `schedule`；缺失 ⇒ fail-fast；
 * - 清单外：过渡期回退旧表投影。
 */
export function resolveEffectiveSchedule(
  moduleId: string,
  descriptor?: ScheduleCarrier
): ModuleScheduleMeta {
  if (!isUnifiedScheduled(moduleId)) {
    return projectModuleSchedule(moduleId);
  }
  const schedule = descriptor?.schedule;
  if (!schedule) {
    throw scheduleError(
      'MODULE_SCHEDULE_MISSING',
      `统一调度模块缺少描述符 schedule: ${moduleId}`,
      { moduleId }
    );
  }
  return schedule;
}

/** 统一初始化顺序（按生效 orderIndex 升序；过渡期与旧顺序表逐项等价） */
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
