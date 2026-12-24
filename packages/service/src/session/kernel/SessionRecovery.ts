/**
 * 阶段 P2（2026-12-22）：只读恢复规划 + 写句柄应用 interruptedTurnClosers。
 *
 * 语义：
 * - 读侧只扫描事件，不改盘；
 * - 仅对“打开且未挂起”的 turn 追加非终态收尾 `turn/end { finishReason:'canceled', synthetic:true }`；
 * - 挂起轮（等待审批/操作）不补 closer；
 * - 应用后再扫描应为空（幂等，不重复追加 closer）。
 */
import { isAwaitingApprovalPayload } from "@openliri/infra/utils/toolContract";
import type { LiriEvent } from "../types/events";
import { REQUEST_END_OUTCOME } from "../types/eventPayloads";
import type {
  SessionAppendResult,
  SessionEventInput,
  SessionHandle,
  SessionPersistencePort,
} from "../contracts/sessionPersistenceContract";
import { replaySessionEvents } from "../state/sessionInvariant";
import { SessionFormatUnsupportedError } from "../contracts/sessionPersistenceContract";

export interface RecoveryPlanOptions {
  now?: number;
  terminationReason?: string;
  /** 覆盖中断工具调用的合成结果文案（测试/诊断用） */
  toolResultText?: string;
}

/**
 * 中断工具调用的合成终态文案（对齐 DSH interruptedTurnClosers 语义）：
 * 结果未知时不得指导模型盲目重试有副作用的操作。
 */
export const INTERRUPTED_TOOL_RESULT_TEXT =
  "工具调用在记录开始后中断，未持久化结果。请先确认外部状态；仅对只读或幂等操作可直接重试。";

interface OpenToolCall {
  seq: number;
  toolCallId: string;
  toolName?: string;
  messageId?: string;
}

function removeMatchingOpenCall(
  calls: Map<number, OpenToolCall>,
  data: { toolCallId?: unknown; callSeq?: unknown },
): void {
  const toolCallId =
    typeof data.toolCallId === "string" ? data.toolCallId : undefined;
  const callSeq =
    typeof data.callSeq === "number" && data.callSeq > 0
      ? data.callSeq
      : undefined;
  for (const [seq, call] of calls) {
    if (
      (callSeq !== undefined && callSeq === seq) ||
      (toolCallId !== undefined && toolCallId === call.toolCallId)
    ) {
      calls.delete(seq);
    }
  }
}

/**
 * 扫描当前仍开放 turn 内尚未获得终态（真实 tool/result 或 tool/canceled）的
 * assistant/tool_call；awaiting_approval 占位结果不算终态。
 */
function collectOpenToolCalls(events: readonly LiriEvent[]): OpenToolCall[] {
  const calls = new Map<number, OpenToolCall>();
  for (const event of events) {
    if (event.type === "turn/start" || event.type === "turn/end") {
      calls.clear();
      continue;
    }
    if (event.type === "assistant/tool_call") {
      const data = event.data as {
        toolCallId?: unknown;
        name?: unknown;
        messageId?: unknown;
      };
      if (typeof data.toolCallId !== "string" || data.toolCallId.length === 0) {
        continue;
      }
      calls.set(event.seq, {
        seq: event.seq,
        toolCallId: data.toolCallId,
        ...(typeof data.name === "string" ? { toolName: data.name } : {}),
        ...(typeof data.messageId === "string"
          ? { messageId: data.messageId }
          : {}),
      });
      continue;
    }
    if (event.type === "tool/result") {
      const data = event.data as {
        toolCallId?: unknown;
        callSeq?: unknown;
        result?: unknown;
      };
      if (isAwaitingApprovalPayload(data.result)) continue;
      removeMatchingOpenCall(calls, data);
      continue;
    }
    if (event.type === "tool/canceled") {
      removeMatchingOpenCall(
        calls,
        event.data as { toolCallId?: unknown; callSeq?: unknown },
      );
    }
  }
  return [...calls.values()].sort((a, b) => a.seq - b.seq);
}

export function planInterruptedTurnRecovery(
  events: readonly LiriEvent[],
  options: RecoveryPlanOptions = {},
): SessionEventInput[] {
  const replay = replaySessionEvents(events);
  const openTurnId = replay.state.openTurnId;
  const openRequests = [...replay.state.requestOpen].sort((a, b) => a - b);
  if (openTurnId === null && openRequests.length === 0) return [];
  // 挂起轮不写 turn/end（审批/等待输入中的合法未闭合），也不补工具/请求终态
  if (replay.state.suspendedTurnId !== null) return [];

  const now = options.now ?? Date.now();
  const plan: SessionEventInput[] = [];
  if (openTurnId !== null) {
    for (const call of collectOpenToolCalls(events)) {
      plan.push({
        type: "tool/result",
        time: now,
        data: {
          callSeq: call.seq,
          toolCallId: call.toolCallId,
          ...(call.toolName ? { toolName: call.toolName } : {}),
          result: options.toolResultText ?? INTERRUPTED_TOOL_RESULT_TEXT,
          isError: true,
          failureKind: "tool_error",
          ...(call.messageId ? { messageId: call.messageId } : {}),
        },
      });
    }
  }
  for (const requestSeq of openRequests) {
    plan.push({
      type: "request/end",
      time: now,
      data: {
        outcome: REQUEST_END_OUTCOME.aborted,
        requestId: requestSeq,
        ...(openTurnId !== null ? { turn: openTurnId } : {}),
      },
    });
  }
  if (openTurnId !== null) {
    plan.push({
      type: "turn/end",
      time: now,
      data: {
        turn: openTurnId,
        finishReason: "canceled",
        synthetic: true,
        terminationReason: options.terminationReason ?? "interrupted",
      },
    });
  }
  return plan;
}

export async function applyRecoveryPlan(
  handle: SessionHandle,
  plan: readonly SessionEventInput[],
): Promise<SessionAppendResult[]> {
  const results: SessionAppendResult[] = [];
  for (const event of plan) {
    results.push(await handle.append(event));
  }
  return results;
}

export interface RecoveryExecutionResult {
  planned: number;
  appended: number;
  results: SessionAppendResult[];
}

/**
 * 读侧扫描后按需打开写句柄应用 closer；无待恢复项时**不打开写句柄**。
 */
export async function recoverInterruptedTurns(
  port: SessionPersistencePort,
  sessionId: string,
  options: RecoveryPlanOptions = {},
): Promise<RecoveryExecutionResult> {
  const reader = await port.openReadOnly(sessionId);
  const events: LiriEvent[] = [];
  try {
    for await (const event of reader.readAll()) {
      events.push(event);
    }
  } finally {
    await reader.close();
  }
  const plan = planInterruptedTurnRecovery(events, options);
  if (plan.length === 0) {
    return { planned: 0, appended: 0, results: [] };
  }
  const handle = await port.openForWrite(sessionId);
  try {
    const results = await applyRecoveryPlan(handle, plan);
    await handle.flush();
    const appended = results.filter((r) => r.ok).length;
    if (appended !== plan.length) {
      throw new SessionFormatUnsupportedError(
        `recovery closer append failed: ${JSON.stringify(results)}`,
      );
    }
    return { planned: plan.length, appended, results };
  } finally {
    await handle.close();
  }
}
