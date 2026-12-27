/**
 * 步骤 loop 支撑：TAORLoop 工厂注册点 + 步骤空隙补充需求暂存（2026-12-27 归并 R06-009-1）
 */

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


/**
 * lro/supplementQueue.ts — B6（2026-11-09）：步骤空隙期间的补充需求暂存
 *
 * demand 会话执行中收到新消息 ⇒ 作为补充需求并入当前计划（设计稿 §5-1）。
 * 编排器的步骤 loop 是**私有实例**（`privateInstance=true`，不入 ChatManager 的
 * `_taorLoops` 缓存）⇒ HTTP steering 端点打不到它们；改由编排器在 `registerStepLoop`
 * 时把暂存的补充需求灌进新 loop。步骤**空隙**（无在飞 loop）期间到达的补充先落这里。
 *
 * 纯模块：只做「会话 → 待投递文案」的暂存与排空，不依赖编排器（避免循环依赖）。
 */
import type { SteeringSource } from '@modules/session/types/eventPayloads';

/** 可接收 steering 的最小接缝（`TAORLoop` 满足） */
export interface SteeringSink {
  queueSteering(message: string, source?: SteeringSource): void;
}

/** sessionId → 待投递的补充需求文案 */
const pending = new Map<string, string[]>();

/** 暂存一条补充需求（等下一个步骤 loop 创建时投递） */
export function enqueueSupplement(sessionId: string, message: string): void {
  const list = pending.get(sessionId);
  if (list) list.push(message);
  else pending.set(sessionId, [message]);
}

/** 步骤 loop 创建时排空该会话的暂存（无暂存 / 无会话 ⇒ no-op） */
export function flushSupplements(
  sessionId: string | null,
  sink: SteeringSink
): void {
  if (!sessionId) return;
  const list = pending.get(sessionId);
  if (!list || list.length === 0) return;
  pending.delete(sessionId);
  for (const message of list) sink.queueSteering(message, 'user');
}
