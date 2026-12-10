/**
 * 压缩编排对 **app 运行时值入口** 的推送注入端口（2026-12-10，P1 context 拆包）。
 *
 * **为什么需要**：`CompactionOrchestrator` 原先经 `@modules/ai`（AI 服务 / 任务分工路由）、
 * `@modules/tools`（Schema 熵观测）与 `@modules/query`（日预算水位）取值；本模块下沉到
 * `packages/context-engine` 后不得反向依赖 `app/src`（R00-001 / package-independence）。
 *
 * **注入方式**：由 app 组合根在启动期推送注册
 * （`app/src/entrypoints/spiWiring.ts`；测试由 `app/tests/setupProjectWorkspacePorts.ts` 注册）。
 * 本包只保留结构契约，不 import 任何 app 值。
 *
 * **未注册时** {@link getCompactionRuntimePort} **抛错**（fail-closed）；调用点均有
 * try/catch 降级（摘要模型回退主模型 / 水位影子跳过 / 升级判定返回 null，见 CS03）。
 */

/** AI 服务的最小结构（app 的 `aiService` 直接满足） */
export interface CompactionAiServiceLike {
  generate: Function;
}

/** 任务分工路由的最小结构（app 的 `modelRouter` 直接满足） */
export interface CompactionModelRouterLike {
  getTasks(): { summary?: string };
  resolveAsync(task: 'summary'): Promise<string>;
}

/** 日预算水位（`getDailyBudget().getUsdState()` 的投影） */
export interface DailyUsdStateLike {
  usedUsd: number;
  limitUsd: number | null | undefined;
}

/** 升级判定所需的观测信号（Schema 熵 + 阈值） */
export interface CompactionEscalationSignalsLike {
  entropyPercent: number | null;
  thresholdPct: number;
}

export interface CompactionRuntimePort {
  /** 取 AI 服务（`{ default: { generate } }`，与 `@modules/ai` 的默认导出形状一致） */
  getAiService(): Promise<{ default: CompactionAiServiceLike }>;
  /** 取任务分工路由（摘要模型独立配置） */
  getModelRouter(): Promise<CompactionModelRouterLike>;
  /** 取日预算水位（USD） */
  getUsdState(): Promise<DailyUsdStateLike>;
  /** 取压缩升级判定信号（Schema 熵观测） */
  getEscalationSignals(): Promise<CompactionEscalationSignalsLike>;
}

let port: CompactionRuntimePort | null = null;

/** 注册实现（组合根调用；重复注册以最后一次为准，便于测试替换） */
export function registerCompactionRuntimePort(
  next: CompactionRuntimePort
): void {
  port = next;
}

/** 取实现；未注册 ⇒ 抛错（fail-closed，不静默降级） */
export function getCompactionRuntimePort(): CompactionRuntimePort {
  if (!port) {
    throw new Error(
      'CompactionRuntimePort 未注册：请在 app 组合根（entrypoints/spiWiring.ts）' +
        '或测试 setup 中调用 registerCompactionRuntimePort()。'
    );
  }
  return port;
}

/** 只读探测（不抛错；供可选能力面判断） */
export function hasCompactionRuntimePort(): boolean {
  return port !== null;
}
