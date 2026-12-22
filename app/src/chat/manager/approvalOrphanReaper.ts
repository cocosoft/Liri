// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 历史孤儿审批调用收割器（2026-12-15，P0-4 / B14）。
 *
 * 背景（真机 `session_mxof4d8dda8faa1a8f`）：事件日志里存在 4 条只有
 * `awaiting_approval` 占位结果、没有最终 `tool/result` 的调用：
 * - 3 条审批卡已 `replied`（用户已批准）但续跑从未发生 ⇒ 不得静默补执行；
 * - 1 条审批卡已 `expired`（TTL 过期）⇒ 复用 P0-6 的过期结案语义；
 * - 对应挂起轮（turn 4 / 16）未闭合，仍可能叠加后续回合（P0-1 同源）。
 *
 * 本模块只做**事件级结案**（不执行、不重放工具），幂等：
 *   1. 全量扫描会话事件中「只有占位结果、无最终结果」的调用；
 *   2. 从占位载荷提取 `inboxId`，只读查询 inbox 状态：
 *      - `expired` ⇒ 最终结果按「审批已过期（未执行）」收口；
 *      - `replied` / `dismissed` ⇒ 最终结果按「审批已通过，但续跑未发生（未执行）」收口；
 *      - `pending` / `processing` / 查不到 ⇒ 保留（不误收）；
 *   3. 对包含已收口孤儿调用的未闭合轮，按 turn 升序写结案
 *      `session/suspension` + 非合成 `turn/end`，并清理进程内挂起登记。
 */

import { getLogger } from '@openliri/infra/monitoring';
import type { LiriEvent } from '@modules/session/types/events';
import type { EventLogQuery, SessionGateway } from '@modules/session';
import {
  INBOX_STATUS_DISMISSED,
  INBOX_STATUS_EXPIRED,
  INBOX_STATUS_PENDING,
  INBOX_STATUS_PROCESSING,
  INBOX_STATUS_REPLIED,
} from '@openliri/service/runtime/InboxManager';
import type { InboxItemStatus } from '@openliri/service/runtime/InboxManager';
import {
  APPROVAL_EXPIRED_REASON,
  APPROVAL_EXPIRED_TOOL_RESULT,
  SUSPENSION_PHASE_EXPIRED,
  extractAwaitingApprovalInfo,
} from './approvalExpiryCloseout';
import {
  clearTurnSuspended,
  isSessionResuming,
  releaseTurnEndReservation,
  tryReserveTurnEnd,
  type TurnEndAppendOptions,
} from '../turnEndRegistry';
import { isApprovalResumePending } from '@openliri/service/runtime/approvalResumeGate';
import { getSessionSuspensionRegistry } from '../services/SessionSuspensionRegistry';
import { createExecutionScope, isScopeCurrent } from './sessionExecutionScope';

const logger = getLogger('chat:manager');

/** 审批已通过但续跑未发生的历史孤儿归因（结构化字段，禁文案匹配 — CS02） */
export const APPROVAL_NOT_RESUMED_REASON = 'approval_not_resumed' as const;

/** 审批已通过但续跑未发生（未执行）的最终工具结果文案 */
export const APPROVAL_NOT_RESUMED_TOOL_RESULT =
  '[FAILED:permission_denied]\n' +
  '⚠️ 工具执行失败: 审批已通过，但续跑未发生（未执行）。该调用曾等待审批，' +
  '批准后未恢复执行；如需执行请重新发起。';

/** `session/suspension` 的「未续跑结案」相位（非状态机词汇，仅事件载荷值） */
const SUSPENSION_PHASE_ABANDONED = 'abandoned' as const;

const REAPER_EVENT_TYPES: LiriEvent['type'][] = [
  'turn/start',
  'turn/end',
  'session/suspension',
  'assistant/tool_call',
  'tool/result',
];
const REAPER_READ_BATCH = 10_000;

type OrphanCloseReason =
  | typeof APPROVAL_EXPIRED_REASON
  | typeof APPROVAL_NOT_RESUMED_REASON;

export interface OrphanInboxSnapshot {
  status: InboxItemStatus;
  sessionId?: string;
  toolCallId?: string;
}

export interface ApprovalOrphanReaperPorts {
  sessionId: string;
  readEvents(query: EventLogQuery): Promise<LiriEvent[]>;
  appendEvent(
    event: LiriEvent,
    options?: TurnEndAppendOptions
  ): Promise<{ ok: boolean; reason?: string; tailSeq: number }>;
  /** 只读查询审批卡状态（调用方注入 inboxManager 或测试替身） */
  lookupInbox(inboxId: string): Promise<OrphanInboxSnapshot | null>;
  now?: () => number;
}

export interface OrphanApprovalReapSummary {
  finalizedCalls: number;
  expiredCalls: number;
  notResumedCalls: number;
  skippedPending: number;
  /** 本次成功结案的未闭合轮（按 turn 升序） */
  closedTurns: number[];
  /** 最后一个结案轮的归因（供会话状态机收口） */
  stateTransitionReason?: OrphanCloseReason;
  /** 是否由宿主侧触发 sessionState 状态机迁移 */
  sessionStateTransitioned?: boolean;
}

interface ToolCallRecord {
  id: string;
  seq: number;
  name?: string;
  messageId?: string;
  turn: number;
  inboxId?: string;
  sawPlaceholder: boolean;
  hasFinalResult: boolean;
}

interface TurnRecord {
  turn: number;
  open: boolean;
  hasCloseoutSuspension: boolean;
  closeoutReason?: OrphanCloseReason;
}

interface OrphanDecision {
  call: ToolCallRecord;
  kind: OrphanCloseReason;
  inboxId: string;
}

async function readAllEvents(
  ports: ApprovalOrphanReaperPorts
): Promise<LiriEvent[]> {
  const all: LiriEvent[] = [];
  let fromSeq = 1;
  for (;;) {
    const batch = await ports.readEvents({
      fromSeq,
      types: REAPER_EVENT_TYPES,
      limit: REAPER_READ_BATCH,
    });
    if (batch.length === 0) break;
    all.push(...batch);
    if (batch.length < REAPER_READ_BATCH) break;
    const lastSeq = batch[batch.length - 1]?.seq;
    const next = typeof lastSeq === 'number' && lastSeq > 0 ? lastSeq + 1 : 0;
    if (next <= fromSeq) break;
    fromSeq = next;
  }
  return all;
}

function scanApprovalCalls(events: readonly LiriEvent[]): {
  calls: Map<string, ToolCallRecord>;
  turns: Map<number, TurnRecord>;
} {
  const calls = new Map<string, ToolCallRecord>();
  const turns = new Map<number, TurnRecord>();
  let currentTurn = 0;

  for (const event of events) {
    const data = (event.data ?? {}) as Record<string, unknown>;
    if (event.type === 'turn/start') {
      const turn = Number(data.turn ?? 0);
      if (turn > 0) {
        currentTurn = turn;
        const prev = turns.get(turn);
        turns.set(turn, {
          turn,
          open: true,
          hasCloseoutSuspension: prev?.hasCloseoutSuspension ?? false,
          ...(prev?.closeoutReason
            ? { closeoutReason: prev.closeoutReason }
            : {}),
        });
      }
    } else if (event.type === 'turn/end') {
      const turn = Number(data.turn ?? 0);
      if (turn > 0) {
        const prev = turns.get(turn);
        turns.set(turn, {
          turn,
          open: false,
          hasCloseoutSuspension: prev?.hasCloseoutSuspension ?? false,
          ...(prev?.closeoutReason
            ? { closeoutReason: prev.closeoutReason }
            : {}),
        });
      }
    } else if (event.type === 'session/suspension') {
      const phase = typeof data.phase === 'string' ? data.phase : '';
      const turn = Number(data.turn ?? currentTurn ?? 0);
      if (
        turn > 0 &&
        (phase === SUSPENSION_PHASE_EXPIRED ||
          phase === SUSPENSION_PHASE_ABANDONED)
      ) {
        const prev = turns.get(turn);
        const reason = data.reason;
        turns.set(turn, {
          turn,
          open: prev?.open ?? false,
          hasCloseoutSuspension: true,
          ...(reason === APPROVAL_EXPIRED_REASON ||
          reason === APPROVAL_NOT_RESUMED_REASON
            ? { closeoutReason: reason }
            : {}),
        });
      }
    } else if (event.type === 'assistant/tool_call') {
      const id = typeof data.toolCallId === 'string' ? data.toolCallId : '';
      if (!id || calls.has(id)) continue;
      const seq =
        typeof event.seq === 'number' && event.seq > 0
          ? event.seq
          : typeof data.callSeq === 'number'
            ? data.callSeq
            : 0;
      calls.set(id, {
        id,
        seq,
        turn: currentTurn,
        sawPlaceholder: false,
        hasFinalResult: false,
        ...(typeof data.name === 'string' ? { name: data.name } : {}),
        ...(typeof data.messageId === 'string'
          ? { messageId: data.messageId }
          : {}),
      });
    } else if (event.type === 'tool/result') {
      const id = typeof data.toolCallId === 'string' ? data.toolCallId : '';
      if (!id) continue;
      const call = calls.get(id);
      if (!call) continue;
      const info = extractAwaitingApprovalInfo(data.result);
      if (info.isPlaceholder) {
        call.sawPlaceholder = true;
        if (info.inboxId) call.inboxId = info.inboxId;
      } else {
        call.hasFinalResult = true;
      }
    }
  }
  return { calls, turns };
}

async function classifyOrphans(
  ports: ApprovalOrphanReaperPorts,
  orphans: readonly ToolCallRecord[]
): Promise<{
  decisions: OrphanDecision[];
  blockedTurns: Set<number>;
  skippedPending: number;
}> {
  const decisions: OrphanDecision[] = [];
  const blockedTurns = new Set<number>();
  let skippedPending = 0;

  for (const call of orphans) {
    if (!call.inboxId) {
      blockedTurns.add(call.turn);
      continue;
    }
    const snapshot = await ports.lookupInbox(call.inboxId);
    if (!snapshot) {
      blockedTurns.add(call.turn);
      continue;
    }
    if (snapshot.sessionId && snapshot.sessionId !== ports.sessionId) {
      blockedTurns.add(call.turn);
      continue;
    }
    if (
      snapshot.status === INBOX_STATUS_PENDING ||
      snapshot.status === INBOX_STATUS_PROCESSING
    ) {
      skippedPending += 1;
      blockedTurns.add(call.turn);
      continue;
    }
    if (snapshot.status === INBOX_STATUS_EXPIRED) {
      decisions.push({
        call,
        kind: APPROVAL_EXPIRED_REASON,
        inboxId: call.inboxId,
      });
      continue;
    }
    if (
      snapshot.status === INBOX_STATUS_REPLIED ||
      snapshot.status === INBOX_STATUS_DISMISSED
    ) {
      decisions.push({
        call,
        kind: APPROVAL_NOT_RESUMED_REASON,
        inboxId: call.inboxId,
      });
      continue;
    }
    // 未知状态：保守保留，不动该轮
    blockedTurns.add(call.turn);
  }
  return { decisions, blockedTurns, skippedPending };
}

function groupByTurn(
  decisions: readonly OrphanDecision[]
): Map<number, OrphanDecision[]> {
  const grouped = new Map<number, OrphanDecision[]>();
  for (const decision of decisions) {
    const bucket = grouped.get(decision.call.turn) ?? [];
    bucket.push(decision);
    grouped.set(decision.call.turn, bucket);
  }
  return grouped;
}

async function appendFinalToolResult(
  ports: ApprovalOrphanReaperPorts,
  decision: OrphanDecision,
  now: () => number
): Promise<boolean> {
  const { call, kind } = decision;
  const result = await ports.appendEvent({
    type: 'tool/result',
    seq: 0,
    time: now(),
    sessionId: ports.sessionId,
    data: {
      callSeq: call.seq,
      toolCallId: call.id,
      ...(call.name ? { toolName: call.name } : {}),
      result:
        kind === APPROVAL_EXPIRED_REASON
          ? APPROVAL_EXPIRED_TOOL_RESULT
          : APPROVAL_NOT_RESUMED_TOOL_RESULT,
      isError: true,
      failureKind: 'permission_denied',
      ...(call.messageId ? { messageId: call.messageId } : {}),
    },
  });
  if (!result.ok) {
    logger.warn('孤儿审批调用：补写最终 tool/result 失败', {
      sessionId: ports.sessionId,
      toolCallId: call.id,
      reason: result.reason,
    });
  }
  return result.ok;
}

async function closeUnclosedTurn(
  ports: ApprovalOrphanReaperPorts,
  turnInfo: TurnRecord,
  bucket: readonly OrphanDecision[],
  now: () => number
): Promise<OrphanCloseReason | null> {
  const closeKind: OrphanCloseReason = bucket.some(
    (d) => d.kind === APPROVAL_EXPIRED_REASON
  )
    ? APPROVAL_EXPIRED_REASON
    : APPROVAL_NOT_RESUMED_REASON;
  const firstSeq = Math.min(
    ...bucket.map((d) => d.call.seq).filter((s) => s > 0)
  );
  const inboxId =
    bucket.find((d) => d.kind === closeKind)?.inboxId ??
    bucket[0]?.inboxId ??
    '';

  // 2026-12-21：`turn/end` 原子占位（与其它写者同登记），避免与真实收口并发双写。
  if (!tryReserveTurnEnd(ports.sessionId, turnInfo.turn)) {
    logger.info('孤儿审批调用：回合终态已被其它写者占用，跳过结案', {
      sessionId: ports.sessionId,
      turn: turnInfo.turn,
    });
    return null;
  }

  if (!turnInfo.hasCloseoutSuspension) {
    const suspension = await ports.appendEvent({
      type: 'session/suspension',
      seq: 0,
      time: now(),
      sessionId: ports.sessionId,
      data: {
        phase:
          closeKind === APPROVAL_EXPIRED_REASON
            ? SUSPENSION_PHASE_EXPIRED
            : SUSPENSION_PHASE_ABANDONED,
        turn: turnInfo.turn,
        reason: closeKind,
        ...(inboxId ? { inboxId } : {}),
        terminationReason: closeKind,
        ...(Number.isFinite(firstSeq) && firstSeq > 0
          ? { suspendedAtCallSeq: firstSeq }
          : {}),
      },
    });
    if (!suspension.ok) {
      releaseTurnEndReservation(ports.sessionId, turnInfo.turn);
      logger.warn('孤儿审批调用：写 session/suspension 结案失败', {
        sessionId: ports.sessionId,
        turn: turnInfo.turn,
        reason: suspension.reason,
      });
      return null;
    }
  }

  const turnEnd = await ports.appendEvent(
    {
      type: 'turn/end',
      seq: 0,
      time: now(),
      sessionId: ports.sessionId,
      data: {
        turn: turnInfo.turn,
        finishReason: 'canceled',
        terminationReason: closeKind,
      },
    },
    { turnEndReservationHeld: true }
  );
  if (!turnEnd.ok) {
    if (turnEnd.reason !== 'duplicate-turn-end') {
      releaseTurnEndReservation(ports.sessionId, turnInfo.turn);
    }
    logger.warn('孤儿审批调用：写 turn/end 收口失败', {
      sessionId: ports.sessionId,
      turn: turnInfo.turn,
      reason: turnEnd.reason,
    });
    return null;
  }
  clearTurnSuspended(ports.sessionId, turnInfo.turn);
  return closeKind;
}

/** 写入终态前复核：收件箱状态必须仍支持原分类（否则放弃该条，不写假终态） */
async function recheckDecision(
  ports: ApprovalOrphanReaperPorts,
  decision: OrphanDecision
): Promise<boolean> {
  const snapshot = await ports.lookupInbox(decision.inboxId);
  if (!snapshot) return false;
  if (
    snapshot.status === INBOX_STATUS_PENDING ||
    snapshot.status === INBOX_STATUS_PROCESSING
  ) {
    return false;
  }
  if (decision.kind === APPROVAL_EXPIRED_REASON) {
    return (
      snapshot.status === INBOX_STATUS_EXPIRED ||
      snapshot.status === INBOX_STATUS_DISMISSED
    );
  }
  return (
    snapshot.status === INBOX_STATUS_REPLIED ||
    snapshot.status === INBOX_STATUS_DISMISSED
  );
}

/**
 * 扫描并收割单会话的历史孤儿审批调用（无孤儿 / 仍 pending ⇒ 零写入）。
 */
export async function reapOrphanApprovalCalls(
  ports: ApprovalOrphanReaperPorts
): Promise<OrphanApprovalReapSummary> {
  // P0-1（2026-12-20）：该会话正在续跑（审批批准 → 续跑在飞）⇒ 不得把正在恢复的
  // `replied` 占位判成历史孤儿，否则会抢先写假终态并关闭 turn，真实结果被幂等过滤。
  // 2026-12-21：覆盖「回复已落地、续跑尚未进入 resumeStream」的等待窗口。
  if (
    isSessionResuming(ports.sessionId) ||
    isApprovalResumePending(ports.sessionId)
  ) {
    return {
      finalizedCalls: 0,
      expiredCalls: 0,
      notResumedCalls: 0,
      skippedPending: 0,
      closedTurns: [],
    };
  }
  const now = ports.now ?? Date.now;
  const scope = createExecutionScope(ports.sessionId, 'approval-reaper');
  const scopedPorts: ApprovalOrphanReaperPorts = {
    ...ports,
    appendEvent: (event, options) =>
      ports.appendEvent(event, { ...options, executionScope: scope }),
  };
  const events = await readAllEvents(ports);
  // 读取事件后二次复核：期间续跑/新执行可能已启动（避免用旧快照写假终态）
  if (
    !isScopeCurrent(scope) ||
    isSessionResuming(ports.sessionId) ||
    isApprovalResumePending(ports.sessionId)
  ) {
    return {
      finalizedCalls: 0,
      expiredCalls: 0,
      notResumedCalls: 0,
      skippedPending: 0,
      closedTurns: [],
    };
  }
  if (events.length === 0) {
    return {
      finalizedCalls: 0,
      expiredCalls: 0,
      notResumedCalls: 0,
      skippedPending: 0,
      closedTurns: [],
    };
  }
  const { calls, turns } = scanApprovalCalls(events);
  const orphans = [...calls.values()]
    .filter((call) => call.sawPlaceholder && !call.hasFinalResult)
    .sort((a, b) => a.seq - b.seq);
  const hasPendingCloseoutTurn = [...turns.values()].some(
    (t) => t.open && t.hasCloseoutSuspension
  );
  if (orphans.length === 0 && !hasPendingCloseoutTurn) {
    return {
      finalizedCalls: 0,
      expiredCalls: 0,
      notResumedCalls: 0,
      skippedPending: 0,
      closedTurns: [],
    };
  }

  const { decisions, blockedTurns, skippedPending } = await classifyOrphans(
    ports,
    orphans
  );
  const grouped = groupByTurn(decisions);
  const orderedTurns = [...grouped.keys()].sort((a, b) => a - b);
  const summary: OrphanApprovalReapSummary = {
    finalizedCalls: 0,
    expiredCalls: 0,
    notResumedCalls: 0,
    skippedPending,
    closedTurns: [],
  };

  for (const turn of orderedTurns) {
    const bucket = grouped.get(turn) ?? [];
    for (const decision of bucket.sort((a, b) => a.call.seq - b.call.seq)) {
      // 写入前再查一次收件箱状态：分类与写终态之间可能发生用户回复/续跑启动
      // （TOCTOU）⇒ 状态已变则放弃该条并阻塞本轮，交由新状态的真实链路收口。
      const latest = await recheckDecision(ports, decision);
      if (!latest) {
        blockedTurns.add(turn);
        continue;
      }
      if (
        isSessionResuming(ports.sessionId) ||
        isApprovalResumePending(ports.sessionId)
      ) {
        blockedTurns.add(turn);
        break;
      }
      const ok = await appendFinalToolResult(scopedPorts, decision, now);
      if (!ok) continue;
      summary.finalizedCalls += 1;
      if (decision.kind === APPROVAL_EXPIRED_REASON) {
        summary.expiredCalls += 1;
      } else {
        summary.notResumedCalls += 1;
      }
    }
    if (turn <= 0) continue;
    const turnInfo = turns.get(turn);
    if (!turnInfo?.open || blockedTurns.has(turn)) continue;
    const reason = await closeUnclosedTurn(scopedPorts, turnInfo, bucket, now);
    if (reason) {
      turnInfo.open = false;
      summary.closedTurns.push(turn);
      summary.stateTransitionReason = reason;
    }
  }

  // 幂等补偿：上次已写结案 suspension 但 turn/end 未成功（结果已落 → 无孤儿可扫）
  for (const turnInfo of [...turns.values()].sort((a, b) => a.turn - b.turn)) {
    if (!turnInfo.open || !turnInfo.hasCloseoutSuspension) continue;
    if (turnInfo.turn <= 0 || blockedTurns.has(turnInfo.turn)) continue;
    if (!tryReserveTurnEnd(ports.sessionId, turnInfo.turn)) continue;
    const closeReason = turnInfo.closeoutReason ?? APPROVAL_EXPIRED_REASON;
    const turnEnd = await scopedPorts.appendEvent(
      {
        type: 'turn/end',
        seq: 0,
        time: now(),
        sessionId: ports.sessionId,
        data: {
          turn: turnInfo.turn,
          finishReason: 'canceled',
          terminationReason: closeReason,
        },
      },
      { turnEndReservationHeld: true }
    );
    if (!turnEnd.ok) {
      if (turnEnd.reason !== 'duplicate-turn-end') {
        releaseTurnEndReservation(ports.sessionId, turnInfo.turn);
      }
      continue;
    }
    turnInfo.open = false;
    clearTurnSuspended(ports.sessionId, turnInfo.turn);
    if (!summary.closedTurns.includes(turnInfo.turn)) {
      summary.closedTurns.push(turnInfo.turn);
      summary.closedTurns.sort((a, b) => a - b);
    }
    summary.stateTransitionReason = closeReason;
  }

  const hasOtherOpenTurn = [...turns.values()].some((t) => t.open);
  if (
    summary.closedTurns.length > 0 &&
    blockedTurns.size === 0 &&
    !hasOtherOpenTurn
  ) {
    getSessionSuspensionRegistry().clear(ports.sessionId);
  }
  if (summary.finalizedCalls > 0 || summary.closedTurns.length > 0) {
    logger.info('孤儿审批调用收割完成', {
      sessionId: ports.sessionId,
      finalizedCalls: summary.finalizedCalls,
      expiredCalls: summary.expiredCalls,
      notResumedCalls: summary.notResumedCalls,
      skippedPending: summary.skippedPending,
      closedTurns: summary.closedTurns,
    });
  }
  return summary;
}

interface OrphanReaperHost {
  /** 该会话是否有活跃流（含审批后续跑）；活跃期间不得收割（P0-1） */
  isSessionStreaming?(sessionId: string): boolean;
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
  // options already include executionScope from the reaper scope
  getSessionMachine(sessionId: string): {
    hasPendingAction(): boolean;
    complete(reason?: string): boolean;
  };
  sessionGateway: SessionGateway;
}

type ReapHostMethod = (
  sessionId?: string
) => Promise<OrphanApprovalReapSummary>;

async function lookupInboxSnapshot(
  inboxId: string
): Promise<OrphanInboxSnapshot | null> {
  const { inboxManager } =
    await import('@openliri/service/runtime/InboxManager');
  const item = await inboxManager.get(inboxId);
  if (!item) return null;
  const meta = (item.metadata ?? {}) as Record<string, unknown>;
  return {
    status: item.status,
    sessionId: item.sessionId,
    ...(typeof meta.toolCallId === 'string'
      ? { toolCallId: meta.toolCallId }
      : {}),
  };
}

/**
 * 装配 `ChatManagerImpl.reapOrphanApprovalCalls`（构造期调用；不新增 `ChatManager.ts` 行数）。
 *
 * - 传 `sessionId` ⇒ 收割该会话（同会话并发调用合并为一次）；
 * - 不传 ⇒ 遍历会话网关全部会话（启动对账入口）。
 * - 会话事件尾部 seq 未变化时跳过重复扫描（同一进程内幂等且低开销）。
 */
// SESS-09（2026-12-20）：会话删除后需清理该会话的尾部 seq 缓存（跨 host 登记，惰性消费）
const forgottenSessions = new Set<string>();

/** 会话删除 ⇒ 通知收割器下次访问时丢弃该会话的尾部缓存 */
export function forgetApprovalOrphanReaperSession(sessionId: string): void {
  forgottenSessions.add(sessionId);
}

export function wireApprovalOrphanReaper(host: object): void {
  const h = host as OrphanReaperHost;
  const lastReapedTail = new Map<string, number>();
  const inFlight = new Map<string, Promise<OrphanApprovalReapSummary>>();

  const emptySummary = (): OrphanApprovalReapSummary => ({
    finalizedCalls: 0,
    expiredCalls: 0,
    notResumedCalls: 0,
    skippedPending: 0,
    closedTurns: [],
  });

  const reapOne = (sessionId: string): Promise<OrphanApprovalReapSummary> => {
    if (forgottenSessions.delete(sessionId)) lastReapedTail.delete(sessionId);
    const running = inFlight.get(sessionId);
    if (running) return running;
    // P0-1（2026-12-20）：会话正在输出 / 续跑在飞 ⇒ 跳过收割（不更新 lastReapedTail，
    // 待流结束后再由下一次加载或启动对账收割真正的历史孤儿）。
    if (h.isSessionStreaming?.(sessionId))
      return Promise.resolve(emptySummary());
    const task = (async () => {
      const tailSeq = await h.getStreamTailSeq(sessionId);
      if (lastReapedTail.get(sessionId) === tailSeq) return emptySummary();
      const result = await reapOrphanApprovalCalls({
        sessionId,
        readEvents: (query) => h.readSessionEvents(sessionId, query),
        appendEvent: (event, options) =>
          h.appendStreamEvent(sessionId, event, options),
        lookupInbox: lookupInboxSnapshot,
      });
      if (result.closedTurns.length > 0 && result.stateTransitionReason) {
        const machine = h.getSessionMachine(sessionId);
        if (machine.hasPendingAction()) {
          result.sessionStateTransitioned = machine.complete(
            result.stateTransitionReason
          );
        }
      }
      lastReapedTail.set(sessionId, await h.getStreamTailSeq(sessionId));
      return result;
    })();
    inFlight.set(sessionId, task);
    void task.then(
      () => inFlight.delete(sessionId),
      () => inFlight.delete(sessionId)
    );
    return task;
  };

  (
    host as unknown as { reapOrphanApprovalCalls: ReapHostMethod }
  ).reapOrphanApprovalCalls = async (sessionId) => {
    if (sessionId) return reapOne(sessionId);
    const total = emptySummary();
    const sessions = await h.sessionGateway.listSessions();
    for (const session of sessions) {
      if (!session.id) continue;
      try {
        const one = await reapOne(session.id);
        total.finalizedCalls += one.finalizedCalls;
        total.expiredCalls += one.expiredCalls;
        total.notResumedCalls += one.notResumedCalls;
        total.skippedPending += one.skippedPending;
        total.closedTurns.push(...one.closedTurns);
        if (one.stateTransitionReason) {
          total.stateTransitionReason = one.stateTransitionReason;
        }
      } catch (err) {
        logger.warn('孤儿审批调用收割：单会话失败，跳过', {
          sessionId: session.id,
          error: String(err),
        });
      }
    }
    total.closedTurns.sort((a, b) => a - b);
    return total;
  };
}
