// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 会话事件不变量与状态归约（P1-1，2026-12-21）
 *
 * 纯函数、零 I/O、零运行时依赖：用于事件追加边界校验、会话回放诊断与故障注入测试。
 * 规则映射到既有 INV-EC-C1/C3/C4、B2、O2/O6：
 * - 同一会话同一时刻只有一个活动 turn；挂起期间不得另开 turn；
 * - 挂起轮不写 turn/end；resumed/expired/abandoned 必须绑定同一挂起 turn；
 * - 同一次工具调用只能有一个终态 tool/result；
 * - request/start 必须在回放收尾前配对 request/end；
 * - 压缩 done 必须单调下降且摘要非空、不嵌套历史摘要。
 */

import { isAwaitingApprovalPayload } from '@openliri/infra/utils/toolContract';
import type { LiriEvent } from '../types/events';

export const SUSPENSION_PHASE = {
  suspended: 'suspended',
  resumed: 'resumed',
  expired: 'expired',
  abandoned: 'abandoned',
} as const;

const COMPACTION_PHASE = {
  done: 'done',
} as const;

const SESSION_STATUS = {
  idle: 'idle',
  running: 'running',
  requiresAction: 'requires_action',
} as const;

export type SessionReplayStatus =
  (typeof SESSION_STATUS)[keyof typeof SESSION_STATUS];

export type SessionInvariantCode =
  | 'SEQ_NOT_MONOTONIC'
  | 'ILLEGAL_TRANSITION'
  | 'TURN_OVERLAP'
  | 'TURN_UNCLOSED'
  | 'TURN_START_WHILE_SUSPENDED'
  | 'SUSPENDED_TURN_ENDED'
  | 'SUSPENSION_TURN_MISMATCH'
  | 'DUPLICATE_TOOL_RESULT'
  | 'ORPHAN_TOOL_RESULT'
  | 'REQUEST_UNCLOSED'
  | 'REQUEST_END_WITHOUT_START'
  | 'COMPACTION_NON_MONOTONIC'
  | 'COMPACTION_EMPTY_SUMMARY'
  | 'COMPACTION_NESTED_SUMMARY';

export interface SessionInvariantViolation {
  code: SessionInvariantCode;
  sessionId: string;
  seq?: number;
  turn?: number;
  detail: Record<string, unknown>;
}

export interface SessionReplayState {
  sessionId: string;
  lastSeq: number;
  openTurnId: number | null;
  openTurnStartedSeq: number | null;
  suspendedTurnId: number | null;
  sessionStatus: SessionReplayStatus;
  toolCallSeqs: ReadonlySet<number>;
  toolCallIds: ReadonlySet<string>;
  toolResults: ReadonlySet<string>;
  requestOpen: ReadonlySet<number>;
}

export function createInitialSessionReplayState(
  sessionId: string
): SessionReplayState {
  return {
    sessionId,
    lastSeq: 0,
    openTurnId: null,
    openTurnStartedSeq: null,
    suspendedTurnId: null,
    sessionStatus: SESSION_STATUS.idle,
    toolCallSeqs: new Set<number>(),
    toolCallIds: new Set<string>(),
    toolResults: new Set<string>(),
    requestOpen: new Set<number>(),
  };
}

function numberOr(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** 只有正数 callSeq 才能作为工具结果去重键；-1/0 是占位哨兵，必须回退到 toolCallId */
function positiveCallSeqOr(value: unknown): number | null {
  const parsed = numberOr(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

function stringOr(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

const SESSION_SUMMARY_WRAPPER_MARKER = '[Previous conversation summary]';

/** 最外层包装头允许；正文再次出现历史摘要标记才算嵌套 */
function hasNestedSummaryMarker(summary: string): boolean {
  const marker = SESSION_SUMMARY_WRAPPER_MARKER.toLowerCase();
  let rest = summary.trim();
  if (rest.toLowerCase().startsWith(marker)) {
    rest = rest.slice(SESSION_SUMMARY_WRAPPER_MARKER.length).trimStart();
  }
  return rest.toLowerCase().includes(marker);
}

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : {};
}

function resultKeyFor(
  callSeq: number | null,
  toolCallId: string | null,
  seq: number
): string {
  if (callSeq !== null) return `call:${callSeq}`;
  if (toolCallId !== null) return `id:${toolCallId}`;
  return `seq:${seq}`;
}

function violation(
  code: SessionInvariantCode,
  state: SessionReplayState,
  event: LiriEvent,
  detail: Record<string, unknown>,
  turn?: number
): SessionInvariantViolation {
  return {
    code,
    sessionId: state.sessionId || event.sessionId,
    seq: event.seq,
    ...(turn !== undefined ? { turn } : {}),
    detail,
  };
}

export function validateSessionEvent(
  state: SessionReplayState,
  event: LiriEvent
): SessionInvariantViolation | null {
  if (event.seq <= state.lastSeq) {
    return violation(
      'SEQ_NOT_MONOTONIC',
      state,
      event,
      { lastSeq: state.lastSeq, seq: event.seq }
    );
  }

  const data = recordOf(event.data);

  if (event.type === 'turn/start') {
    const turn = numberOr(data.turn);
    if (turn === null) {
      return violation('ILLEGAL_TRANSITION', state, event, {
        reason: 'turn/start missing numeric turn',
      });
    }
    if (state.suspendedTurnId !== null) {
      return violation(
        'TURN_START_WHILE_SUSPENDED',
        state,
        event,
        { suspendedTurnId: state.suspendedTurnId, newTurn: turn },
        turn
      );
    }
    if (state.openTurnId !== null) {
      return violation(
        'TURN_OVERLAP',
        state,
        event,
        { activeTurnId: state.openTurnId, newTurn: turn },
        turn
      );
    }
    return null;
  }

  if (event.type === 'turn/end') {
    const turn = numberOr(data.turn) ?? state.openTurnId ?? undefined;
    if (turn === undefined || state.openTurnId === null) {
      return violation('ILLEGAL_TRANSITION', state, event, {
        reason: 'turn/end without open turn',
        eventTurn: numberOr(data.turn),
        openTurnId: state.openTurnId,
      });
    }
    if (state.suspendedTurnId !== null) {
      return violation(
        'SUSPENDED_TURN_ENDED',
        state,
        event,
        {
          openTurnId: state.openTurnId,
          suspendedTurnId: state.suspendedTurnId,
        },
        turn
      );
    }
    if (state.openTurnId !== turn) {
      return violation(
        'ILLEGAL_TRANSITION',
        state,
        event,
        { reason: 'turn/end turn mismatch', openTurnId: state.openTurnId, turn },
        turn
      );
    }
    return null;
  }

  if (event.type === 'session/suspension') {
    const phase = stringOr(data.phase);
    const turn = numberOr(data.turn) ?? state.openTurnId ?? undefined;
    if (phase === SUSPENSION_PHASE.suspended) {
      if (state.openTurnId === null || turn === undefined) {
        return violation('ILLEGAL_TRANSITION', state, event, {
          reason: 'suspension without open turn',
          phase,
        });
      }
      if (turn !== state.openTurnId) {
        return violation(
          'SUSPENSION_TURN_MISMATCH',
          state,
          event,
          { phase, expectedTurn: state.openTurnId, gotTurn: turn },
          turn
        );
      }
      if (
        state.suspendedTurnId !== null &&
        state.suspendedTurnId !== turn
      ) {
        return violation(
          'SUSPENSION_TURN_MISMATCH',
          state,
          event,
          { phase, suspendedTurnId: state.suspendedTurnId, gotTurn: turn },
          turn
        );
      }
      return null;
    }
    if (
      phase === SUSPENSION_PHASE.resumed ||
      phase === SUSPENSION_PHASE.expired ||
      phase === SUSPENSION_PHASE.abandoned
    ) {
      if (state.suspendedTurnId === null) {
        // P2：孤儿/历史未挂起轮次的收口允许直接写 expired/abandoned（绑定 openTurn），
        // 但 resumed 仍必须来自真实挂起态。
        const orphanCloseout =
          (phase === SUSPENSION_PHASE.expired ||
            phase === SUSPENSION_PHASE.abandoned) &&
          state.openTurnId !== null &&
          turn === state.openTurnId;
        if (!orphanCloseout) {
          return violation('ILLEGAL_TRANSITION', state, event, {
            reason: 'suspension phase without suspended turn',
            phase,
          });
        }
        return null;
      }
      if (turn === undefined) {
        return violation('ILLEGAL_TRANSITION', state, event, {
          reason: 'suspension phase without suspended turn',
          phase,
        });
      }
      if (turn !== state.suspendedTurnId) {
        return violation(
          'SUSPENSION_TURN_MISMATCH',
          state,
          event,
          { phase, suspendedTurnId: state.suspendedTurnId, gotTurn: turn },
          turn
        );
      }
    }
    return null;
  }

  if (event.type === 'tool/result') {
    const toolCallId = stringOr(data.toolCallId);
    const callSeq = positiveCallSeqOr(data.callSeq);
    const key = resultKeyFor(callSeq, toolCallId, event.seq);
    // 审批挂起占位结果不是终态：批准续跑后同一工具调用仍会写入真实终态。
    // 只对终态做重复判定与登记，避免占位把真实结果判成 DUPLICATE_TOOL_RESULT。
    const isPlaceholder = isAwaitingApprovalPayload(data.result);
    if (!isPlaceholder && state.toolResults.has(key)) {
      return violation('DUPLICATE_TOOL_RESULT', state, event, {
        callSeq,
        toolCallId,
        key,
      });
    }
    const matchedCall =
      (callSeq !== null && state.toolCallSeqs.has(callSeq)) ||
      (toolCallId !== null && state.toolCallIds.has(toolCallId));
    if (!matchedCall) {
      return violation('ORPHAN_TOOL_RESULT', state, event, {
        callSeq,
        toolCallId,
        key,
      });
    }
    return null;
  }

  if (event.type === 'assistant/tool_call') {
    return null;
  }

  if (event.type === 'request/start') {
    return null;
  }

  if (event.type === 'request/end') {
    const requestId = numberOr(data.requestId);
    if (requestId === null || !state.requestOpen.has(requestId)) {
      return violation('REQUEST_END_WITHOUT_START', state, event, {
        requestId,
        openRequests: [...state.requestOpen],
      });
    }
    return null;
  }

  if (event.type === 'context/compaction') {
    const phase = stringOr(data.phase);
    if (phase !== COMPACTION_PHASE.done) return null;
    const before = numberOr(data.beforeTokens);
    const after = numberOr(data.afterTokens);
    if (before !== null && after !== null && after >= before) {
      return violation('COMPACTION_NON_MONOTONIC', state, event, {
        beforeTokens: before,
        afterTokens: after,
      });
    }
    const summary = typeof data.summary === 'string' ? data.summary.trim() : '';
    // Tier2 折叠允许显式 summaryEmpty:true 哨兵；缺失摘要且未声明空摘要才判违规
    if (summary.length === 0 && data.summaryEmpty !== true) {
      return violation('COMPACTION_EMPTY_SUMMARY', state, event, {
        summaryEmpty: data.summaryEmpty === true,
        hasSummaryField: typeof data.summary === 'string',
      });
    }
    if (hasNestedSummaryMarker(summary)) {
      return violation('COMPACTION_NESTED_SUMMARY', state, event, {
        summaryLength: summary.length,
      });
    }
    return null;
  }

  return null;
}

export function reduceSessionReplayState(
  state: SessionReplayState,
  event: LiriEvent
): SessionReplayState {
  const toolCallSeqs = new Set(state.toolCallSeqs);
  const toolCallIds = new Set(state.toolCallIds);
  const toolResults = new Set(state.toolResults);
  const requestOpen = new Set(state.requestOpen);
  const next: SessionReplayState = {
    ...state,
    lastSeq: event.seq,
    toolCallSeqs,
    toolCallIds,
    toolResults,
    requestOpen,
  };
  const data = recordOf(event.data);

  if (event.type === 'turn/start') {
    const turn = numberOr(data.turn);
    if (turn !== null) {
      next.openTurnId = turn;
      next.openTurnStartedSeq = event.seq;
      next.sessionStatus = SESSION_STATUS.running;
    }
    return next;
  }

  if (event.type === 'turn/end') {
    next.openTurnId = null;
    next.openTurnStartedSeq = null;
    next.suspendedTurnId = null;
    next.sessionStatus = SESSION_STATUS.idle;
    return next;
  }

  if (event.type === 'session/suspension') {
    const phase = stringOr(data.phase);
    const turn = numberOr(data.turn) ?? state.openTurnId;
    if (phase === SUSPENSION_PHASE.suspended) {
      next.suspendedTurnId = turn;
      next.sessionStatus = SESSION_STATUS.requiresAction;
    } else if (phase === SUSPENSION_PHASE.resumed) {
      next.suspendedTurnId = null;
      next.sessionStatus = SESSION_STATUS.running;
    } else if (
      phase === SUSPENSION_PHASE.expired ||
      phase === SUSPENSION_PHASE.abandoned
    ) {
      next.suspendedTurnId = null;
      next.sessionStatus = SESSION_STATUS.requiresAction;
    }
    return next;
  }

  if (event.type === 'assistant/tool_call') {
    const toolCallId = stringOr(data.toolCallId);
    toolCallSeqs.add(event.seq);
    if (toolCallId) toolCallIds.add(toolCallId);
    return next;
  }

  if (event.type === 'tool/result') {
    if (isAwaitingApprovalPayload(data.result)) return next;
    const toolCallId = stringOr(data.toolCallId);
    const callSeq = positiveCallSeqOr(data.callSeq);
    toolResults.add(resultKeyFor(callSeq, toolCallId, event.seq));
    return next;
  }

  if (event.type === 'request/start') {
    requestOpen.add(event.seq);
    return next;
  }

  if (event.type === 'request/end') {
    const requestId = numberOr(data.requestId);
    if (requestId !== null) requestOpen.delete(requestId);
    return next;
  }

  return next;
}

export interface ReplayResult {
  state: SessionReplayState;
  violations: SessionInvariantViolation[];
}

export function replaySessionEvents(
  events: ReadonlyArray<LiriEvent>,
  sessionIdFallback?: string
): ReplayResult {
  const sessionId =
    events[0]?.sessionId ?? sessionIdFallback ?? 'unknown';
  let state = createInitialSessionReplayState(sessionId);
  const violations: SessionInvariantViolation[] = [];

  for (const event of events) {
    const problem = validateSessionEvent(state, event);
    if (problem) {
      violations.push(problem);
      continue;
    }
    state = reduceSessionReplayState(state, event);
  }

  for (const requestSeq of state.requestOpen) {
    violations.push({
      code: 'REQUEST_UNCLOSED',
      sessionId: state.sessionId,
      seq: requestSeq,
      detail: { startedSeq: requestSeq },
    });
  }

  if (state.openTurnId !== null && state.suspendedTurnId === null) {
    violations.push({
      code: 'TURN_UNCLOSED',
      sessionId: state.sessionId,
      turn: state.openTurnId,
      ...(state.openTurnStartedSeq !== null
        ? { seq: state.openTurnStartedSeq }
        : {}),
      detail: {
        turn: state.openTurnId,
        startedSeq: state.openTurnStartedSeq,
      },
    });
  }

  return { state, violations };
}
