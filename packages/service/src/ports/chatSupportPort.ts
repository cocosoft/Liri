/**
 * Chat 支撑能力端口（service 层，2026-12-10，S5 期 7）
 *
 * **为什么需要**：`packages/query` 的 TAOR 适配器与 `packages/tool-agent` 的子代理结算
 * 需要 app 的 chat 编排面能力（todo 提取、无人值守代答、demand 记账、思考标签剥离、
 * yield 结算台账与投递）。chat 属**明确留 app** 的编排面，直接 import 会让包反向依赖
 * `app/src`（R00-001 / package-independence）。
 *
 * **注入方式**：app 组合根 `entrypoints/spiWiring.ts`（生产）与
 * `app/tests/setupProjectWorkspacePorts.ts`（测试 preload）注册同一映射。
 *
 * **未注册时** {@link getChatSupportPort} **抛错**（fail-closed）；可选能力面应先经
 * {@link hasChatSupportPort} 判断。
 */

import type { TodoBlockData } from '@shared/types/todo-block';

/** 交互工具的最小形状（`Tool` 的 `requiresUserInteraction` 子集） */
export interface ChatInteractionToolLike {
  requiresUserInteraction?: () => boolean;
}

/** 交互调用参数的最小形状（ReAct 链 `input` / TAOR 链 `arguments` 二选一） */
export interface ChatInteractionCallLike {
  id: string;
  name: string;
  input?: unknown;
  arguments?: Record<string, unknown>;
}

/** 会话最小形状（`metadata` 承载 demand 记账等标记） */
export interface ChatAutoAnswerSessionLike {
  id: string;
  metadata?: unknown;
}

/** yield 结算台账（`SettlementOutbox` 的消费侧子集） */
export interface ChatSettlementOutboxLike {
  enqueue(params: { sessionId: string; endedAt: number }): Promise<number>;
  claim(id: number): Promise<unknown>;
  markDelivered(id: number): Promise<boolean>;
  markFailed(id: number, error: string): Promise<boolean>;
}

/** yield 结算信号 */
export interface ChatYieldSettlementSignalLike {
  sessionId: string;
  endedAt: number;
}

export interface ChatSupportPort {
  /** 从工具结果 metadata 提取 todo 数据（无 ⇒ `null`） */
  extractTodoData(toolResult: unknown): TodoBlockData | null;
  /** 无人值守代答：`true` = 已自动答复（调用方跳过挂起） */
  autoAnswerUnattended(
    tool: ChatInteractionToolLike | undefined,
    call: ChatInteractionCallLike,
    session: ChatAutoAnswerSessionLike,
    isRecovery?: boolean
  ): boolean;
  /** demand 会话问询记账（内存标记 + 落盘钩子） */
  noteDemandAsk(session: ChatAutoAnswerSessionLike): void;
  /** 剥离模型输出中的思考标签 */
  stripThinkResponseTags(content: string): string;
  /** yield 结算台账（懒初始化；不可用 ⇒ `null`） */
  getSettlementOutbox(): ChatSettlementOutboxLike | null;
  /** 向监听器投递结算信号；`true` = 至少一个监听器 ack */
  notifyYieldSettled(signal: ChatYieldSettlementSignalLike): Promise<boolean>;
  /**
   * #2762：该会话当前是否登记了 yield 等待；普通同步子代理完成时无等待登记，
   * 调用方应跳过结算台账/投递，避免制造 failed outbox 与“无等待登记”warn。
   */
  hasYieldWaiting?(sessionId: string): boolean;
}

let port: ChatSupportPort | null = null;

/** 注册实现（组合根调用；重复注册以最后一次为准，便于测试替换） */
export function registerChatSupportPort(next: ChatSupportPort): void {
  port = next;
}

/** 取实现；未注册 ⇒ 抛错（fail-closed，不静默降级） */
export function getChatSupportPort(): ChatSupportPort {
  if (!port) {
    throw new Error(
      'ChatSupportPort 未注册：请在 app 组合根（entrypoints/spiWiring.ts）' +
        '或测试 setup 中调用 registerChatSupportPort()。'
    );
  }
  return port;
}

/** 只读探测（不抛错；供可选能力面判断） */
export function hasChatSupportPort(): boolean {
  return port !== null;
}
