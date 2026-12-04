/**
 * 步骤 TAORLoop 工厂注册点（进程级单例，U-22 / R04-001 行数拆分）
 *
 * 从 `LongRunningTaskOrchestrator.ts` 外移：类型 + 注册点 + 读取点。
 * 语义与迁移前逐字一致：chat 层启动时注册一次；未注册 ⇒ 步骤退回纯文本执行。
 *
 * 背景（2026-10-08 长程任务「执行不了」根因）：`getOrCreateOrchestrator()` 原先**从不注入**
 * TAORLoop ⇒ 经该入口启动的任务每个步骤都退化为「纯 LLM 文本执行」（模型看不到工具）。
 * 现由本模块持有一个进程级工厂，六个编排入口共享同一注入点。
 */
import type { TAORLoop } from '@modules/query';

/** 步骤编排所用 TAORLoop 工厂的签名（与 `PdcaLauncher.deps.taorLoopFactory` 一致） */
export type StepLoopFactory = (
  sessionId: string,
  opts?: {
    maxTurnsMultiplier?: number;
    privateInstance?: boolean;
    /** 执行角色（P1-1 补线：LRO 步骤固定 `executor`） */
    roleId?: string;
  }
) => TAORLoop;

let stepLoopFactory: StepLoopFactory | undefined;

/**
 * 注册步骤 TAORLoop 工厂（chat 层启动时调用；未注册 ⇒ 退回纯文本执行，不报错）。
 * 传 `undefined` 可清除注册（测试还原进程级状态用）。
 */
export function setStepLoopFactory(factory: StepLoopFactory | undefined): void {
  stepLoopFactory = factory;
}

/** 读取当前注册的步骤 TAORLoop 工厂（未注册 ⇒ `undefined`） */
export function getStepLoopFactory(): StepLoopFactory | undefined {
  return stepLoopFactory;
}
