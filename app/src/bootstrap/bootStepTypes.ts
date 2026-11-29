/**
 * 启动步骤契约（S0，2026-11-29）
 *
 * 上位方案：`.trae/specs/boot-pipeline-switch-plan.md` §5 **S0** —— 把 `main.ts` 中 T1 的
 * 内联初始化块抽成**命名函数**（纯搬运 + 依赖注入）。S0 只改变"代码放在哪"，不改变：
 * 执行顺序、`wrapInit` 的失败语义、日志 module 名（`main`）、任何 fire-and-forget 时序。
 *
 * 依赖注入的用意：S1 把 `initFailures`/`wrapInit` 迁进 `BootContext.runStep` 后，这些步骤
 * 函数**无需再改**（`run` 换成 `ctx.runStep` 即可），避免"双轨两套实现"漂移。
 */
import type { Logger } from '@openliri/infra/monitoring';

/**
 * 步骤包装器。
 *
 * - S0：`main.ts` 的 `wrapInit`（失败 → 记 `initFailures`；`critical` → `process.exit(1)`）；
 * - S1 起：`BootContext.runStep`（失败 → 记 `ctx.failures`；`critical` → 中止管道）。
 */
export type BootStepRunner = (
  module: string,
  fn: () => Promise<void>,
  opts?: { critical?: boolean; fallbackMsg?: string }
) => Promise<void>;

/** 步骤函数的共用依赖 */
export interface BootStepDeps {
  /** 与 `main.ts` **同一个** logger（保持 module 名 `main` 与既有日志逐行一致） */
  logger: Logger;
  run: BootStepRunner;
}
