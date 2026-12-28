// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * toolLoopTermination —— 工具循环收尾（`ReActToolLoop.finalize()` 及其派生）（S4 切分第 3 片）
 *
 * **来源**：`chat/ReActToolLoop.ts` 的
 * `finalize` / `computeFinalMessage` / `settleTerminalState` / `flushTerminalSettlement` /
 * `mapTerminationToGoalReason` / `resolveTerminationOutput` / `settleGoalForTurnNow`。
 * 方法体、注释、日志文案**逐字保留**，仅把宿主状态改为经 `ToolLoopTerminationHost` 读取。
 *
 * **语义边界（不得在此处引入"第二个判据"）**：
 * - 最终消息正文与 `metadata.finishReason` 的唯一来源仍是 `./terminationOutput`
 *   （`resolveTerminationOutput` + `suppressDuplicateApprovalNotice`）；
 * - 落 Goal 的**幂等**由宿主 `isTerminalSettled/markTerminalSettled` 承担
 *   （`finalize()` 每轮至少被调用 2 次，见原注释 N1）。
 *
 * 日志 module 名仍为 `chat:reactToolLoop`（与拆分前一致，日志检索口径不变）。
 */

import {
  getLoopRunStore,
  mapTerminationToStopReason,
} from '@openliri/infra/system/loopRuns';
import { getLogger } from '@openliri/infra/monitoring';
import type { TerminationReason } from '@modules/query';
import {
  buildLessonChecklist,
  getAppliedLessons,
  settleGoalForTurn,
  type GoalTurnReason,
} from '@modules/tasks';
import type { Message } from '@modules/session/types/message.js';
import { inheritToolCallDeclarations } from './utils/toolCallDeclarations.js';
import type { ToolLoopContext } from './ToolLoopRunner.js';
import {
  SUCCESS_TURN_REASONS,
  resolveTerminationOutput,
  suppressDuplicateApprovalNotice,
  type TerminationOutput,
} from './terminationOutput';

const logger = getLogger('chat:reactToolLoop');

/** 收尾所需的最小循环状态面（超集由 `ReActToolLoopState` 结构满足） */
export interface ToolLoopTerminationLoopState {
  assistantMessage: Message | null;
  maxIterationsSummary?: string;
  loopDetected: { detector: string; message: string } | null;
}

/** `ToolLoopTerminationHost` 的**调用时快照**（骨架状态随轮次变化 ⇒ 每次收尾重建宿主） */
export interface ToolLoopTerminationSnapshot {
  terminationReason: TerminationReason;
  iteration: number;
  maxIterations: number;
  lastError?: string;
  forceConvergeReason?: string;
  supersededConvergeReasons: string[];
  droppedToolCallsAtStop: number;
  maxTotalDurationMs: number;
  loopStartedAt: number;
  lastBudgetExhausted?: { kind: 'loop' | 'daily'; suspended: boolean };
  isLongTaskSignal: boolean;
  toolBudget: { consumedTurns: number; maxTurns: number; toolCalls: number };
}

/** 收尾的宿主依赖（实例引用 + 快照 + 两个幂等标记的读写闭包） */
export interface ToolLoopTerminationHost extends ToolLoopTerminationSnapshot {
  ctx: ToolLoopContext;
  loopState: ToolLoopTerminationLoopState;
  isTerminalSettled(): boolean;
  markTerminalSettled(): void;
  getPendingSettle(): Promise<void> | null;
  setPendingSettle(settle: Promise<void> | null): void;
  /**
   * 终止原因 ⇒ 目标层原因码（唯一实现仍在 `./terminationOutput`）。
   * 经宿主导出，保证宿主侧实例级替身（测试/诊断）仍能观察到该判定。
   */
  mapTerminationToGoalReason(reason: TerminationReason): GoalTurnReason | null;
  /** 落 Goal 的执行体（宿主私有方法，便于实例级替身观测副作用次数） */
  settleGoalForTurnNow(reason: GoalTurnReason): Promise<void>;
}

/**
 * 轮级熔断 / 压缩停滞 / 终止 ⇒ **落 Goal 状态**的执行体（P1-2 / P1-4 / N2，二期 F3-1 起可 await）。
 *
 * - **零回归**：该会话无未终结目标时 `settleGoalForTurn` 立即返回 `null`（不建行、不写库）；
 * - **不掩盖失败**：catch 留痕（CS03）——目标状态属"意图/观测面"，落盘失败**不得抛出**给收尾路径；
 * - **可观测**（二期 F3-1 / 治 N4）：返回 Promise，由调用方决定 await 还是显式 detach。
 */
export async function settleGoalForTurnNow(
  sessionId: string,
  reason: GoalTurnReason
): Promise<void> {
  try {
    await settleGoalForTurn({ sessionId, reason });
  } catch (err) {
    // @ignore-catch — 目标状态属观测/意图面，落盘失败不得影响本轮收尾（CS03）
    logger.warn('reactToolLoop:goal_turn_settle_failed', {
      sessionId,
      reason,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * 最终消息的**纯投影**（无副作用、可重入）。
 *
 * 文案与 metadata.finishReason 由 `resolveTerminationOutput()` 单一来源提供
 * （一期 F1-1：此前 `finalize` 与 `getTerminationTip` 各写一份同样的文案，两处一旦
 * 漂移，"流里提示"与"落库提示"就会对不上）。
 */
export function projectLoopFinalMessage(
  host: ToolLoopTerminationHost
): Message {
  return projectFinalMessage({
    termination: resolveLoopTerminationOutput(host),
    assistantMessage: host.loopState.assistantMessage ?? undefined,
    sessionId: host.ctx.session.id,
    createAssistantMessage: (content, options) =>
      host.ctx.messageService.createAssistantMessage(content, options),
  });
}

/**
 * 终止**副作用**（当前为"落 Goal"）—— **幂等**，每轮至多执行一次。
 *
 * 把"哪些终止会落 Goal"从 `if` 分支的**物理位置**改为**从终止原因派生**（与 D5 同构的修法）。
 *
 * ⚠️ 落 Goal 的**语义边界**（二期 N2，2026-09-23）：
 * - `loop_detected` ⇒ `turn_error`：**真·无进展**，推进 `no_progress_streak`（达阈值 ⇒ 终态 `failed`）；
 * - `max_turns` / `timeout` / `budget_exhausted` / `error` / `aborted` ⇒ 走 N2 新增的
 *   **只记录**原因码（`turn_limit` / `turn_timeout` / `turn_budget_exhausted` /
 *   `turn_interrupted` / `user_aborted`）：**不改状态、不计无进展、不触发 idle 续接**
 *   —— 它们都不是"无进展"，混入计数会把目标误判为失败，`user_aborted` 更会与用户意图相反。
 */
export function settleLoopTerminalState(host: ToolLoopTerminationHost): void {
  if (host.isTerminalSettled()) return;
  host.markTerminalSettled();

  const reason = host.terminationReason;

  recordReactLoopRun({
    sessionId: host.ctx.session.id,
    startedAt: host.loopStartedAt,
    reason,
    iteration: host.iteration,
  });

  // P1-2（B2-4，2026-09-23）+ 二期 N2：**把"哪些终止落 Goal"从 `if` 分支的物理位置改为
  // 从终止原因派生**（与 D5 同构的修法）。
  // - `loop_detected` ⇒ `turn_error`：既有语义 —— **推进** `no_progress_streak`，达阈值落终态；
  // - 其余非完成原因 ⇒ N2 新增的**只记录**原因码（不改状态、不计数、不触发 idle 续接）。
  const goalReason = host.mapTerminationToGoalReason(reason);

  // 三期 F3-1（治 N4，2026-09-23）：副作用**同步发起、边界 await** ——
  // 骨架的 `finalize()` 保持同步签名（否则要改 10 处 `return this.finalize(...)`
  // 与 3 个子类签名，收益相同而风险高得多）；此处记录 pending promise，
  // 由 `flushTerminalSettlement()` 在轮次边界（拿到最终消息后）await ⇒ 失败可被观测/断言。
  // 二期 O2-2（2026-09-24）：**接续**此前已登记的中途落盘（如 `compaction_stalled`）——
  // 直接覆盖赋值会让 `flushTerminalSettlement()` 只 await 到后者，先发的那次又变成"无人可等"。
  const previousSettle = host.getPendingSettle();
  host.setPendingSettle(
    (async () => {
      if (previousSettle) await previousSettle;
      if (goalReason) {
        await host.settleGoalForTurnNow(goalReason);
      }

      // 二期 F2-5（治 N3）：`max_turns` 与 `loop_detected` 同时命中时，循环检测信号此前被
      // **整个吞掉**（既无提示也无 metadata）。此处留痕一次（提示文案已在投影侧并列上报）。
      if (reason === 'max_turns' && host.loopState.loopDetected) {
        logger.warn('reactToolLoop:loop_detected_shadowed_by_max_turns', {
          sessionId: host.ctx.session.id,
          detector: host.loopState.loopDetected.detector,
          message: host.loopState.loopDetected.message,
          iteration: host.iteration,
          maxIterations: host.maxIterations,
        });
      }
    })()
  );
}

/**
 * 等待本轮终止副作用落定（**幂等**）。
 *
 * 由轮次边界（`streamMessageFlow` 取到最终消息之后）调用 ⇒ 落盘失败/耗时**可被 await
 * 观测与断言**，而不是只留一条无人可等的 `warn`（治 N4 / D2）。
 * 未发起过副作用（如正常完成无需落 Goal）⇒ 立即 resolve。
 */
export async function flushLoopTerminalSettlement(
  host: ToolLoopTerminationHost
): Promise<void> {
  await (host.getPendingSettle() ?? Promise.resolve());
}

/** 终止输出（U-22/S1 外移；实现在 `./terminationOutput`，行为等价搬迁）。 */
export function resolveLoopTerminationOutput(
  host: ToolLoopTerminationHost
): ReturnType<typeof resolveTerminationOutput> {
  const output = resolveTerminationOutput({
    reason: host.terminationReason,
    iteration: host.iteration,
    maxIterations: host.maxIterations,
    maxIterationsSummary: host.loopState.maxIterationsSummary,
    isLongTaskSignal: host.isLongTaskSignal,
    toolBudget: host.toolBudget,
    loopDetected: host.loopState.loopDetected,
    lastBudgetExhausted: host.lastBudgetExhausted,
    lastError: host.lastError,
    // 2026-12-10：强制收敛的归因（收尾文案据此区分"收敛"与"真·轮次耗尽"）
    forcedConvergeReason: host.forceConvergeReason,
    // 2026-12-11（复查项 F）：同轮被压制的其它收敛原因并列上报（不再只进日志）
    supersededConvergeReasons: host.supersededConvergeReasons,
    droppedToolCallsAtStop: host.droppedToolCallsAtStop,
    maxTotalDurationMs: host.maxTotalDurationMs,
    assistantMessageContent: host.loopState.assistantMessage?.content as
      | string
      // BUG-E（2026-10-27）：需读块内 `value` 才能判定"是否有可见正文"
      | Array<{ type: string; value?: unknown }>
      | undefined,
    // Q5（2026-11-30）：中止收尾时据此判断"用户是否已发新消息"（抑制旧轮停止提示）
    messages: host.ctx.session.messages,
    assistantMessageId: host.loopState.assistantMessage?.id,
  });
  // 2026-11-11：连续「等待审批」不再重复追回同一提示（真机单轮 7 条相同气泡）
  return suppressDuplicateApprovalNotice(
    output,
    host.ctx.session.messages,
    host.loopState.assistantMessage?.id
  );
}

// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 最终消息投影（从 `ReActToolLoop.computeFinalMessage` 外移，2026-12-07）
 *
 * 为什么外移：`ReActToolLoop.ts` 已接近 2000 行上限（R04-001）；本投影是**纯字符串/消息
 * 组装**，与循环执行无耦合，外移后主类只保留一行调用。
 *
 * 行为不变：终止文案与 `metadata.finishReason` 仍由 `resolveTerminationOutput()` 单一来源提供；
 * P2 仅追加「本轮已应用教训」的收尾检查清单（正常收尾 + 模型有正文时）。
 */

export interface FinalMessageProjectionInput {
  termination: TerminationOutput;
  assistantMessage: Message | undefined;
  sessionId: string;
  createAssistantMessage: (
    content: string,
    options: { sessionId: string; id?: string }
  ) => Message;
}

/** 终止输出 + 已累积正文 ⇒ 最终 assistant 消息（可重入） */
export function projectFinalMessage(
  input: FinalMessageProjectionInput
): Message {
  const { termination, assistantMessage, sessionId } = input;
  const { suffix, finishReason, concurrentReasons, emptyOutputFallback } =
    termination;

  const rawContent = assistantMessage?.content;
  const base = typeof rawContent === 'string' ? rawContent : '';
  // P2（2026-12-07）：仅正常收尾且模型有正文时追加收尾检查清单；
  // 不改变 finishReason / 终止归因，也不把空回复"填成"有正文。
  const lessonSuffix =
    (!finishReason || SUCCESS_TURN_REASONS.has(finishReason)) &&
    base.trim().length > 0
      ? (buildLessonChecklist(getAppliedLessons(sessionId)) ?? '')
      : '';

  // 无终止提示且已有消息（正文非空）⇒ 原样返回，零行为变更（`finishReason` 存在时仍需投影）
  if (!suffix && !finishReason && !lessonSuffix && assistantMessage) {
    return assistantMessage;
  }

  const msg = input.createAssistantMessage(base + suffix + lessonSuffix, {
    sessionId,
    // 复用流式主路径已创建的消息 id（P0-fix 同源意图）：否则新消息换 id，前端流式 chunk
    // （见 streamMessageFlow 的补发点）会挂到另一个气泡上，兜底文案反而"看不见"。
    ...(assistantMessage ? { id: assistantMessage.id } : {}),
  });
  // 2026-11-20：终止投影须继承已累积声明（否则同 id 落盘覆盖为空、工具结果全成孤儿）
  inheritToolCallDeclarations(msg, assistantMessage?.metadata);
  if (finishReason || concurrentReasons?.length || emptyOutputFallback) {
    // A3（2026-09-05）：截断/循环/预算终止消息 metadata 落 finishReason
    //（自由 Record、JSON 落库无需 schema 扩展）
    // 一期 O1-1（2026-09-24）：并列上报的**并发终止原因**一并落 metadata —— 此前循环信号
    // 只出现在文案里（metadata.finishReason 仍为 max_turns）⇒ 按 metadata 消费的下游丢事实。
    const withMeta = msg as { metadata?: Record<string, unknown> };
    withMeta.metadata = {
      ...withMeta.metadata,
      ...(finishReason ? { finishReason } : {}),
      ...(concurrentReasons?.length ? { concurrentReasons } : {}),
      // BUG-A（2026-10-27）：兜底文案的结构化标记 —— 下游据此区分"模型产出"与
      // "系统兜底"，**禁止**对文案做字符串匹配（CS02）。
      ...(emptyOutputFallback ? { emptyOutputFallback: true } : {}),
    };
  }
  return msg;
}

/**
 * ReAct 循环台账写入（P1-1，2026-12-03；R04-001 行数拆分）
 */

export interface ReactLoopRunInput {
  sessionId: string;
  startedAt: number;
  reason: string | undefined;
  iteration: number;
}

/** 一次 ReAct 运行结束写一行 `loop_runs`（fail-open：内部只 warn） */
export function recordReactLoopRun(input: ReactLoopRunInput): void {
  void getLoopRunStore().record({
    loopType: 'react',
    loopKey: input.sessionId,
    sessionId: input.sessionId,
    stopReason: mapTerminationToStopReason(input.reason),
    // P1：原始原因供写入侧精确派生 facet（awaiting_approval 与「跳过」共用 loop_blocked）
    ...(input.reason ? { terminationReason: input.reason } : {}),
    triggerKind: 'chat',
    startedAt: input.startedAt,
    endedAt: Date.now(),
    // P4：原始原因由 record() 统一并入 metadata（此处不重复写，避免两条路径语义不一）
    metadata: {
      iteration: input.iteration,
    },
  });
}
