/**
 * Task 12：旧/新会话崩溃恢复 closer 共享语义。
 *
 * 输入是扫描得到的事件状态（开放 turn / request / tool_call 与挂起集合）；
 * 输出是固定顺序的 closer 规格：tool/result → request/end → turn/end。
 * 本模块只做纯逻辑，不读写磁盘、不分配 seq/time/sessionId。
 */
import { isAwaitingApprovalPayload } from "@openliri/infra/utils/toolContract";
import type { LiriEvent } from "../types/events";
import { REQUEST_END_OUTCOME } from "../types/eventPayloads";
import { SUSPENSION_PHASE } from "../state/sessionInvariant";

export const INTERRUPTED_TOOL_RESULT_TEXT =
  "工具调用在记录开始后中断，未持久化结果。请先确认外部状态；仅对只读或幂等操作可直接重试。";
export const RECOVERY_TURN_FINISH_REASON = "canceled";
export const RECOVERY_TERMINATION_REASON = "interrupted";
export const INTERRUPTED_TOOL_FAILURE_KIND = "tool_error";

export interface OpenToolCallInfo {
  seq: number;
  toolCallId: string;
  toolName?: string;
  messageId?: string;
}

export interface OpenRequestInfo {
  requestId: number;
  turn?: number;
}

export interface RecoveryCloserInput {
  openTurns: number[];
  openRequests: OpenRequestInfo[];
  openToolCalls: OpenToolCallInfo[];
  toolResultText: string;
  turnFinishReason: string;
  terminationReason: string;
  toolFailureKind: string;
}

export interface RecoveryCloserSpec {
  type: "tool/result" | "request/end" | "turn/end";
  data: Record<string, unknown>;
}

function removeMatchingOpenCall(
  calls: Map<number, OpenToolCallInfo>,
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
 * 统一的事件扫描状态机：同时供 kernel（数组回放）与 legacy（逐行流式扫描）使用。
 */
export class RecoveryEventTracker {
  private readonly openTurns = new Set<number>();
  private readonly suspendedTurns = new Set<number>();
  private readonly openRequests = new Map<number, number | null>();
  private readonly openCalls = new Map<number, OpenToolCallInfo>();
  private activeTurn: number | null = null;

  applyEvent(event: LiriEvent): void {
    const data = (event.data ?? {}) as Record<string, unknown>;
    if (event.type === "turn/start") {
      const turn = typeof data.turn === "number" ? data.turn : null;
      if (turn !== null) {
        this.openTurns.add(turn);
        this.activeTurn = turn;
        for (const suspended of [...this.suspendedTurns]) {
          if (suspended < turn) this.suspendedTurns.delete(suspended);
        }
      }
      this.openCalls.clear();
      return;
    }
    if (event.type === "turn/end") {
      const turn = typeof data.turn === "number" ? data.turn : null;
      if (turn !== null) {
        this.openTurns.delete(turn);
        this.suspendedTurns.delete(turn);
        if (this.activeTurn === turn) this.activeTurn = null;
      }
      this.openCalls.clear();
      return;
    }
    if (event.type === "request/start") {
      this.openRequests.set(event.seq, this.activeTurn);
      return;
    }
    if (event.type === "request/end") {
      const requestId = Number(data.requestId);
      if (Number.isFinite(requestId)) this.openRequests.delete(requestId);
      return;
    }
    if (event.type === "session/suspension") {
      const phase = typeof data.phase === "string" ? data.phase : "";
      const turn = typeof data.turn === "number" ? data.turn : 0;
      if (turn <= 0) return;
      if (phase === SUSPENSION_PHASE.suspended) this.suspendedTurns.add(turn);
      else if (
        phase === SUSPENSION_PHASE.resumed ||
        phase === SUSPENSION_PHASE.expired ||
        phase === SUSPENSION_PHASE.abandoned
      ) {
        this.suspendedTurns.delete(turn);
      }
      return;
    }
    if (event.type === "assistant/tool_call") {
      const toolCallId =
        typeof data.toolCallId === "string" ? data.toolCallId : "";
      if (!toolCallId) return;
      this.openCalls.set(event.seq, {
        seq: event.seq,
        toolCallId,
        ...(typeof data.name === "string" ? { toolName: data.name } : {}),
        ...(typeof data.messageId === "string"
          ? { messageId: data.messageId }
          : {}),
      });
      return;
    }
    if (event.type === "tool/result") {
      if (isAwaitingApprovalPayload(data.result)) return;
      removeMatchingOpenCall(this.openCalls, {
        toolCallId: data.toolCallId,
        callSeq: data.callSeq,
      });
      return;
    }
    if (event.type === "tool/canceled") {
      removeMatchingOpenCall(this.openCalls, {
        toolCallId: data.toolCallId,
        callSeq: data.callSeq,
      });
    }
  }

  getOpenTurns(): number[] {
    return [...this.openTurns].sort((a, b) => a - b);
  }

  getSuspendedTurns(): number[] {
    return [...this.suspendedTurns].sort((a, b) => a - b);
  }

  getAllOpenRequests(): OpenRequestInfo[] {
    return [...this.openRequests.entries()]
      .sort(([a], [b]) => a - b)
      .map(([requestId, turn]) => ({
        requestId,
        ...(turn !== null ? { turn } : {}),
      }));
  }

  getOpenToolCalls(): OpenToolCallInfo[] {
    return [...this.openCalls.values()]
      .sort((a, b) => a.seq - b.seq)
      .map((call) => ({ ...call }));
  }

  getRequestTurn(requestId: number): number | undefined {
    const turn = this.openRequests.get(requestId);
    return turn === null || turn === undefined ? undefined : turn;
  }
}

export function planRecoveryClosers(
  input: RecoveryCloserInput,
): RecoveryCloserSpec[] {
  const plan: RecoveryCloserSpec[] = [];
  for (const call of [...input.openToolCalls].sort((a, b) => a.seq - b.seq)) {
    plan.push({
      type: "tool/result",
      data: {
        callSeq: call.seq,
        toolCallId: call.toolCallId,
        ...(call.toolName ? { toolName: call.toolName } : {}),
        result: input.toolResultText,
        isError: true,
        failureKind: input.toolFailureKind,
        ...(call.messageId ? { messageId: call.messageId } : {}),
      },
    });
  }
  const requests = [...input.openRequests].sort(
    (a, b) => a.requestId - b.requestId,
  );
  for (const request of requests) {
    plan.push({
      type: "request/end",
      data: {
        outcome: REQUEST_END_OUTCOME.aborted,
        requestId: request.requestId,
        ...(request.turn !== undefined ? { turn: request.turn } : {}),
      },
    });
  }
  for (const turn of [...input.openTurns].sort((a, b) => a - b)) {
    plan.push({
      type: "turn/end",
      data: {
        turn,
        finishReason: input.turnFinishReason,
        synthetic: true,
        terminationReason: input.terminationReason,
      },
    });
  }
  return plan;
}
