// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 审批卡 TTL 过期 ⇒ 挂起轮与调用的事件级收口（2026-12-15，P0-6 / B13）。
 *
 * 背景（真机 `session_mxof4d8dda8faa1a8f`）：`inboxApproval` 的
 * `convergeSessionAfterApprovalExpiry` 只把持久化会话收回 `active` + 内存生命周期事件，
 * 事件日志里没有 `sessionState` 迁移、没有挂起轮结案、被挂起调用也没有最终 `tool/result`
 * ⇒ turn 永久悬空、下次输入会再开重叠 turn（INV-EC-O4 / O6 / C3）。
 *
 * 本模块只负责**事件收口**（不执行、不重放被拦工具）：
 *   1. 为挂起轮中仍只有 `awaiting_approval` 占位结果的调用补最终 `tool/result`
 *      （失败归因 `permission_denied`，文案明确「审批已过期（未执行）」）；
 *   2. 写 `session/suspension{phase:'expired', turn, reason:'approval_expired', inboxId}`；
 *   3. 写非合成 `turn/end{turn, finishReason:'canceled', terminationReason:'approval_expired'}`；
 *   4. 清理进程内挂起登记（`clearTurnSuspended` + `SessionSuspensionRegistry.clear`）。
 *
 * 幂等：已闭合 / 已有最终结果 / 已有 expired 标记时不重复写；`turn/end` 另有
 * `tryReserveTurnEnd` 原子占位。写入失败只告警、不伪造成成功（CS03）。
 */

import { getLogger } from '@openliri/infra/monitoring';
import type { LiriEvent } from '@modules/session/types/events';
import type { EventLogQuery } from '@modules/session';
import { classifyTurnTail } from '@modules/session';
import {
  clearTurnSuspended,
  findSuspendedTurn,
  releaseTurnEndReservation,
  tryReserveTurnEnd,
  type TurnEndAppendOptions,
} from '../turnEndRegistry';
import { getSessionSuspensionRegistry } from '../services/SessionSuspensionRegistry';
import { createExecutionScope, isScopeCurrent } from './sessionExecutionScope';

const logger = getLogger('chat:manager');

/** 审批过期的统一归因字面量（结构化字段，禁文案匹配 — CS02） */
export const APPROVAL_EXPIRED_REASON = 'approval_expired' as const;

/** `session/suspension` 的过期结案相位（供其他结案模块复用，避免散落状态字面量） */
export const SUSPENSION_PHASE_EXPIRED = 'expired' as const;

/** 审批过期未执行的最终工具结果文案（P0-6 与 P0-4 收割器共用） */
export const APPROVAL_EXPIRED_TOOL_RESULT =
  '[FAILED:permission_denied]\n' +
  '⚠️ 工具执行失败: 审批已过期（未执行）。该审批卡已超过有效期，本次调用不会执行；' +
  '如需执行请重新发起。';

/** 解析后的审批占位信息（`pendingApproval:true` 或 `status:'awaiting_approval'`） */
export interface AwaitingApprovalInfo {
  isPlaceholder: boolean;
  /** 占位载荷内携带的审批卡 id（若有） */
  inboxId?: string;
}

function tryParseJsonCandidate(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    // @ignore-catch — 工具结果可能带 `[OK]` 等前缀（历史写法），继续尝试截取 JSON 边界
  }
  const objectStart = raw.indexOf('{');
  if (objectStart >= 0) {
    const objectEnd = raw.lastIndexOf('}');
    if (objectEnd > objectStart) {
      try {
        return JSON.parse(raw.slice(objectStart, objectEnd + 1));
      } catch {
        // @ignore-catch — 对象边界解析失败，继续尝试数组边界
      }
    }
  }
  const arrayStart = raw.indexOf('[');
  if (arrayStart >= 0) {
    const arrayEnd = raw.lastIndexOf(']');
    if (arrayEnd > arrayStart) {
      try {
        return JSON.parse(raw.slice(arrayStart, arrayEnd + 1));
      } catch {
        // @ignore-catch — 解析失败按非 JSON 字符串处理（返回非占位）
      }
    }
  }
  return undefined;
}

function inspectApprovalPayload(
  value: unknown,
  depth = 0
): AwaitingApprovalInfo {
  if (depth > 4 || value == null) return { isPlaceholder: false };
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return { isPlaceholder: false };
    const parsed = tryParseJsonCandidate(trimmed);
    return parsed === undefined
      ? { isPlaceholder: false }
      : inspectApprovalPayload(parsed, depth + 1);
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const info = inspectApprovalPayload(item, depth + 1);
      if (info.isPlaceholder) return info;
    }
    return { isPlaceholder: false };
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (obj.type === 'tool_result' && ('value' in obj || 'content' in obj)) {
      const nested = inspectApprovalPayload(
        obj.value ?? obj.content,
        depth + 1
      );
      if (nested.isPlaceholder) return nested;
    }
    if (obj.pendingApproval === true || obj.status === 'awaiting_approval') {
      const inboxId =
        typeof obj.inboxId === 'string' && obj.inboxId
          ? obj.inboxId
          : undefined;
      return { isPlaceholder: true, ...(inboxId ? { inboxId } : {}) };
    }
  }
  return { isPlaceholder: false };
}

/**
 * 从 `tool/result` 载荷提取审批占位信息（兼容 JSON 字符串 / `[OK]` 前缀 / 嵌套 tool_result 块）。
 *
 * 单一实现：P0-6 过期收口与 P0-4 历史孤儿收割器共用同一判据（CS01）。
 */
export function extractAwaitingApprovalInfo(
  payload: unknown
): AwaitingApprovalInfo {
  return inspectApprovalPayload(payload);
}

const EXPIRY_SCAN_INITIAL_WINDOW = 500;
const EXPIRY_SCAN_MAX_WINDOW = 10_000;
const EXPIRY_EVENT_TYPES: LiriEvent['type'][] = [
  'turn/start',
  'turn/end',
  'session/suspension',
  'assistant/tool_call',
  'tool/result',
];

export interface ApprovalExpiryCloseoutPorts {
  sessionId: string;
  toolCallId?: string;
  inboxId: string;
  tailSeq: number;
  /** 进程内挂起登记（重启后可为空；事件日志尾部仍是权威判定） */
  fallbackSuspendedTurn: number | null;
  readEvents(query: EventLogQuery): Promise<LiriEvent[]>;
  appendEvent(
    event: LiriEvent,
    options?: TurnEndAppendOptions
  ): Promise<{ ok: boolean; reason?: string; tailSeq: number }>;
  now?: () => number;
}

export interface ApprovalExpiryCloseoutResult {
  closedTurn?: number;
  finalizedCalls: number;
  /** 是否由 ChatManager 侧触发了 sessionState 状态机迁移（事件审计已落） */
  sessionStateTransitioned?: boolean;
}

interface TurnToolCall {
  id: string;
  seq: number;
  name?: string;
  messageId?: string;
}

/** 读覆盖挂起轮的尾部窗口（窗口不足时按 4 倍扩张，与 turnTail 同口径） */
async function readExpiryEvents(
  ports: ApprovalExpiryCloseoutPorts
): Promise<LiriEvent[]> {
  if (ports.tailSeq <= 0) return [];
  let window = EXPIRY_SCAN_INITIAL_WINDOW;
  for (;;) {
    const fromSeq = Math.max(1, ports.tailSeq - window);
    const events = await ports.readEvents({
      fromSeq,
      types: EXPIRY_EVENT_TYPES,
      limit: EXPIRY_SCAN_MAX_WINDOW,
    });
    const hasTurnBoundary = events.some(
      (e) => e.type === 'turn/start' || e.type === 'turn/end'
    );
    if (hasTurnBoundary || fromSeq === 1 || window >= EXPIRY_SCAN_MAX_WINDOW) {
      return events;
    }
    window *= 4;
  }
}

/**
 * 收口审批过期导致的挂起轮与未决调用；无挂起轮 / 已闭合 ⇒ 安静 no-op。
 */
export async function closeOutApprovalExpiredTurn(
  ports: ApprovalExpiryCloseoutPorts
): Promise<ApprovalExpiryCloseoutResult> {
  const scope = createExecutionScope(ports.sessionId, 'approval-expiry');
  const appendScoped = (event: LiriEvent, options?: TurnEndAppendOptions) =>
    ports.appendEvent(event, { ...options, executionScope: scope });
  const events = await readExpiryEvents(ports);
  if (!isScopeCurrent(scope)) return { finalizedCalls: 0 };
  const tail = classifyTurnTail(events);
  if (!tail.open) return { finalizedCalls: 0 };

  const suspendedTurn =
    tail.suspended && tail.turn && tail.turn > 0
      ? tail.turn
      : ports.fallbackSuspendedTurn && ports.fallbackSuspendedTurn > 0
        ? ports.fallbackSuspendedTurn
        : 0;
  if (suspendedTurn <= 0) return { finalizedCalls: 0 };

  let turnStartIndex = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type !== 'turn/start') continue;
    const turn = Number(
      (event.data as { turn?: unknown } | undefined)?.turn ?? 0
    );
    if (turn === suspendedTurn) {
      turnStartIndex = i;
      break;
    }
  }
  const slice = turnStartIndex >= 0 ? events.slice(turnStartIndex + 1) : events;

  const calls = new Map<string, TurnToolCall>();
  const callOrder: string[] = [];
  const awaitingPlaceholderIds = new Set<string>();
  const finalResultIds = new Set<string>();
  let hasExpiredSuspension = false;

  for (const event of slice) {
    const data = (event.data ?? {}) as Record<string, unknown>;
    if (event.type === 'assistant/tool_call') {
      const toolCallId =
        typeof data.toolCallId === 'string' ? data.toolCallId : '';
      if (!toolCallId || calls.has(toolCallId)) continue;
      const seq =
        typeof event.seq === 'number' && event.seq > 0
          ? event.seq
          : typeof data.callSeq === 'number'
            ? data.callSeq
            : 0;
      calls.set(toolCallId, {
        id: toolCallId,
        seq,
        ...(typeof data.name === 'string' ? { name: data.name } : {}),
        ...(typeof data.messageId === 'string'
          ? { messageId: data.messageId }
          : {}),
      });
      callOrder.push(toolCallId);
    } else if (event.type === 'tool/result') {
      const toolCallId =
        typeof data.toolCallId === 'string' ? data.toolCallId : '';
      if (!toolCallId) continue;
      if (extractAwaitingApprovalInfo(data.result).isPlaceholder) {
        awaitingPlaceholderIds.add(toolCallId);
      } else {
        finalResultIds.add(toolCallId);
      }
    } else if (event.type === 'session/suspension') {
      if (
        data.phase === SUSPENSION_PHASE_EXPIRED &&
        Number(data.turn ?? suspendedTurn) === suspendedTurn
      ) {
        hasExpiredSuspension = true;
      }
    }
  }

  // 目标调用可能因窗口截断不在当前轮切片内：全窗口按 id 再查一次，避免漏收口
  if (
    ports.toolCallId &&
    !calls.has(ports.toolCallId) &&
    !finalResultIds.has(ports.toolCallId)
  ) {
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i];
      if (event.type !== 'assistant/tool_call') continue;
      const data = (event.data ?? {}) as Record<string, unknown>;
      if (data.toolCallId !== ports.toolCallId) continue;
      const seq = typeof event.seq === 'number' ? event.seq : 0;
      if (seq <= 0) break;
      calls.set(ports.toolCallId, {
        id: ports.toolCallId,
        seq,
        ...(typeof data.name === 'string' ? { name: data.name } : {}),
        ...(typeof data.messageId === 'string'
          ? { messageId: data.messageId }
          : {}),
      });
      callOrder.push(ports.toolCallId);
      awaitingPlaceholderIds.add(ports.toolCallId);
      break;
    }
  }

  const unresolved = callOrder.filter(
    (id) =>
      calls.get(id)!.seq > 0 &&
      !finalResultIds.has(id) &&
      (awaitingPlaceholderIds.has(id) || id === ports.toolCallId)
  );

  const now = ports.now ?? Date.now;
  let finalizedCalls = 0;
  let firstResolvedCallSeq = 0;
  for (const id of unresolved) {
    const call = calls.get(id)!;
    if (firstResolvedCallSeq <= 0) firstResolvedCallSeq = call.seq;
    const result = await appendScoped({
      type: 'tool/result',
      seq: 0,
      time: now(),
      sessionId: ports.sessionId,
      data: {
        callSeq: call.seq,
        toolCallId: call.id,
        ...(call.name ? { toolName: call.name } : {}),
        result: APPROVAL_EXPIRED_TOOL_RESULT,
        isError: true,
        failureKind: 'permission_denied',
        ...(call.messageId ? { messageId: call.messageId } : {}),
      },
    });
    if (result.ok) finalizedCalls += 1;
    else {
      logger.warn('审批过期：补写最终 tool/result 失败', {
        sessionId: ports.sessionId,
        toolCallId: call.id,
        reason: result.reason,
      });
    }
  }

  // 2026-12-21：turn/end 原子占位（与其它收口写者共用登记，避免并发双写终态）
  if (!tryReserveTurnEnd(ports.sessionId, suspendedTurn)) {
    logger.info('审批过期：回合终态已被其它写者占用，跳过收口', {
      sessionId: ports.sessionId,
      turn: suspendedTurn,
    });
    return { finalizedCalls };
  }

  if (!hasExpiredSuspension) {
    const suspension = await appendScoped({
      type: 'session/suspension',
      seq: 0,
      time: now(),
      sessionId: ports.sessionId,
      data: {
        phase: SUSPENSION_PHASE_EXPIRED,
        turn: suspendedTurn,
        reason: APPROVAL_EXPIRED_REASON,
        inboxId: ports.inboxId,
        terminationReason: APPROVAL_EXPIRED_REASON,
        ...(firstResolvedCallSeq > 0
          ? { suspendedAtCallSeq: firstResolvedCallSeq }
          : {}),
      },
    });
    if (!suspension.ok) {
      releaseTurnEndReservation(ports.sessionId, suspendedTurn);
      logger.warn('审批过期：写 session/suspension expired 失败', {
        sessionId: ports.sessionId,
        turn: suspendedTurn,
        reason: suspension.reason,
      });
      return { finalizedCalls };
    }
  }

  const turnEnd = await appendScoped(
    {
      type: 'turn/end',
      seq: 0,
      time: now(),
      sessionId: ports.sessionId,
      data: {
        turn: suspendedTurn,
        finishReason: 'canceled',
        terminationReason: APPROVAL_EXPIRED_REASON,
      },
    },
    { turnEndReservationHeld: true }
  );
  if (!turnEnd.ok) {
    if (turnEnd.reason !== 'duplicate-turn-end') {
      releaseTurnEndReservation(ports.sessionId, suspendedTurn);
    }
    logger.warn('审批过期：写 turn/end 收口失败', {
      sessionId: ports.sessionId,
      turn: suspendedTurn,
      reason: turnEnd.reason,
    });
    return { finalizedCalls };
  }

  clearTurnSuspended(ports.sessionId, suspendedTurn);
  getSessionSuspensionRegistry().clear(ports.sessionId);
  return { closedTurn: suspendedTurn, finalizedCalls };
}

/** ChatManager 侧需要的公开方法 + 会话状态机访问（运行期实例） */
interface CloseoutHost {
  getStreamTailSeq(sessionId: string): Promise<number>;
  readSessionEvents(
    sessionId: string,
    query: EventLogQuery
  ): Promise<LiriEvent[]>;
  appendStreamEvent(
    sessionId: string,
    event: LiriEvent,
    options?: TurnEndAppendOptions
  ): Promise<{ ok: boolean; reason?: string; tailSeq: number }>;
  getSessionMachine(sessionId: string): {
    hasPendingAction(): boolean;
    complete(reason?: string): boolean;
  };
}

/**
 * 装配 `ChatManagerImpl.closeOutApprovalExpiredTurn`（由构造期调用，避免继续膨胀
 * `ChatManager.ts` 已触达 2000 行大小棘轮）。
 */
export function wireApprovalExpiryCloseout(host: object): void {
  const h = host as CloseoutHost;
  (
    host as unknown as {
      closeOutApprovalExpiredTurn: (
        sessionId: string,
        opts: { toolCallId?: string; inboxId: string }
      ) => Promise<{
        closedTurn?: number;
        finalizedCalls: number;
        sessionStateTransitioned?: boolean;
      }>;
    }
  ).closeOutApprovalExpiredTurn = async (sessionId, opts) => {
    const result = await closeOutApprovalExpiredTurn({
      sessionId,
      toolCallId: opts.toolCallId,
      inboxId: opts.inboxId,
      tailSeq: await h.getStreamTailSeq(sessionId),
      fallbackSuspendedTurn: findSuspendedTurn(sessionId),
      readEvents: (query) => h.readSessionEvents(sessionId, query),
      appendEvent: (event, options) =>
        h.appendStreamEvent(sessionId, event, options),
    });
    let sessionStateTransitioned = false;
    if (result.closedTurn) {
      const machine = h.getSessionMachine(sessionId);
      if (machine.hasPendingAction()) {
        sessionStateTransitioned = machine.complete(APPROVAL_EXPIRED_REASON);
      }
    }
    return { ...result, sessionStateTransitioned };
  };
}
