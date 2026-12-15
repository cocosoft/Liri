// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 审批—回合—调用三方绑定解析（P0-4 / B16，2026-12-15）。
 *
 * 背景（真机 `session_mxof4d8dda8faa1a8f`）：turn 12 挂起后批准，续跑却接管 turn 13；
 * turn 13 的批准又接管 turn 12（`findSuspendedTurn` 只取"最新/单一挂起轮"）。
 * 本模块提供**纯函数**：按审批卡携带的 `(turn, toolCallId, inboxId)` 绑定在事件流中
 * 反查唯一挂起轮；无绑定才走历史兼容（由调用方 `findSuspendedTurn` 兜底）。
 */

import type { LiriEvent } from '@modules/session/types/events';
import type { EventLogQuery } from '@modules/session';
import { findOpenTurns } from '../services/turnOwnership';
import { extractAwaitingApprovalInfo } from './approvalExpiryCloseout';

/** 审批续跑绑定三元组（字段均可选：旧卡/旧事件可能只有部分） */
export interface ApprovalResumeBinding {
  inboxId?: string;
  toolCallId?: string;
  turn?: number;
}

export type SuspendedTurnResolution =
  | { kind: 'bound'; turn: number }
  | { kind: 'unbound' }
  | { kind: 'conflict'; reason: string; candidates: number[] };

const BINDING_EVENT_TYPES: LiriEvent['type'][] = [
  'turn/start',
  'turn/end',
  'session/suspension',
  'assistant/tool_call',
  'tool/result',
];
const BINDING_READ_BATCH = 10_000;

/** 读取审批绑定解析所需事件（分批覆盖全历史，避免长会话窗口截断） */
export async function readApprovalResumeEvents(
  readEvents: (sessionId: string, query: EventLogQuery) => Promise<LiriEvent[]>,
  sessionId: string
): Promise<LiriEvent[]> {
  const all: LiriEvent[] = [];
  let fromSeq = 1;
  for (;;) {
    const batch = await readEvents(sessionId, {
      fromSeq,
      types: BINDING_EVENT_TYPES,
      limit: BINDING_READ_BATCH,
    });
    if (batch.length === 0) break;
    all.push(...batch);
    if (batch.length < BINDING_READ_BATCH) break;
    const lastSeq = batch[batch.length - 1]?.seq;
    const next = typeof lastSeq === 'number' && lastSeq > 0 ? lastSeq + 1 : 0;
    if (next <= fromSeq) break;
    fromSeq = next;
  }
  return all;
}

interface BindingScan {
  toolCallTurn: Map<string, number>;
  toolCallInbox: Map<string, string>;
  suspensionBinding: Map<number, { inboxId?: string; toolCallId?: string }>;
}

function scanBindingEvidence(events: readonly LiriEvent[]): BindingScan {
  const toolCallTurn = new Map<string, number>();
  const toolCallInbox = new Map<string, string>();
  const suspensionBinding = new Map<
    number,
    { inboxId?: string; toolCallId?: string }
  >();
  let currentTurn = 0;
  for (const event of events) {
    const data = (event.data ?? {}) as Record<string, unknown>;
    if (event.type === 'turn/start') {
      const turn = Number(data.turn ?? 0);
      if (turn > 0) currentTurn = turn;
    } else if (event.type === 'assistant/tool_call') {
      const id = typeof data.toolCallId === 'string' ? data.toolCallId : '';
      if (id && currentTurn > 0) toolCallTurn.set(id, currentTurn);
    } else if (event.type === 'tool/result') {
      const id = typeof data.toolCallId === 'string' ? data.toolCallId : '';
      if (!id) continue;
      const info = extractAwaitingApprovalInfo(data.result);
      if (!info.isPlaceholder) continue;
      if (info.inboxId) toolCallInbox.set(id, info.inboxId);
      if (!toolCallTurn.has(id) && currentTurn > 0) {
        toolCallTurn.set(id, currentTurn);
      }
    } else if (event.type === 'session/suspension') {
      const phase = typeof data.phase === 'string' ? data.phase : '';
      const turn = Number(data.turn ?? currentTurn ?? 0);
      if (phase !== 'suspended' || turn <= 0) continue;
      const prev = suspensionBinding.get(turn) ?? {};
      if (typeof data.inboxId === 'string' && data.inboxId) {
        prev.inboxId = data.inboxId;
      }
      if (typeof data.toolCallId === 'string' && data.toolCallId) {
        prev.toolCallId = data.toolCallId;
      }
      suspensionBinding.set(turn, prev);
    }
  }
  return { toolCallTurn, toolCallInbox, suspensionBinding };
}

function hasBinding(binding: ApprovalResumeBinding | undefined): boolean {
  if (!binding) return false;
  return Boolean(
    binding.inboxId ||
    binding.toolCallId ||
    (typeof binding.turn === 'number' && binding.turn > 0)
  );
}

/**
 * 按审批绑定解析唯一挂起轮。
 *
 * - 无任何绑定字段 ⇒ `unbound`（调用方走既有 `findSuspendedTurn` 兼容）；
 * - 命中恰 1 个未闭合挂起轮 ⇒ `bound`；
 * - 0 或 >1 个候选 ⇒ `conflict`（调用方 fail-fast，禁止静默接管别的回合）。
 */
export function resolveSuspendedTurnForApproval(
  events: readonly LiriEvent[],
  binding: ApprovalResumeBinding | undefined
): SuspendedTurnResolution {
  if (!hasBinding(binding)) return { kind: 'unbound' };
  const b = binding as ApprovalResumeBinding;
  const openSuspended = findOpenTurns(events).filter((t) => t.suspended);
  if (openSuspended.length === 0) {
    return {
      kind: 'conflict',
      reason: 'no_open_suspended_turn',
      candidates: [],
    };
  }
  const scan = scanBindingEvidence(events);
  const matches: number[] = [];
  for (const t of openSuspended) {
    if (typeof b.turn === 'number' && b.turn > 0 && t.turn !== b.turn) continue;
    let ok = true;
    if (b.toolCallId) {
      const byEvent = scan.suspensionBinding.get(t.turn)?.toolCallId;
      const byCall = scan.toolCallTurn.get(b.toolCallId);
      if (byEvent !== b.toolCallId && byCall !== t.turn) ok = false;
    }
    if (ok && b.inboxId) {
      const byEvent = scan.suspensionBinding.get(t.turn)?.inboxId;
      let byPlaceholder = false;
      for (const [callId, inboxId] of scan.toolCallInbox) {
        if (inboxId === b.inboxId && scan.toolCallTurn.get(callId) === t.turn) {
          byPlaceholder = true;
          break;
        }
      }
      if (byEvent !== b.inboxId && !byPlaceholder) ok = false;
    }
    if (ok) matches.push(t.turn);
  }
  if (matches.length === 1) return { kind: 'bound', turn: matches[0] };
  if (matches.length > 1) {
    return {
      kind: 'conflict',
      reason: 'multiple_matching_suspended_turns',
      candidates: matches,
    };
  }
  return { kind: 'conflict', reason: 'binding_mismatch', candidates: [] };
}

/** 反查全部工具调用所属回合（结果归属校验用；批量一次扫描） */
export function resolveToolCallTurns(
  events: readonly LiriEvent[]
): Map<string, number> {
  return scanBindingEvidence(events).toolCallTurn;
}

/** 反查某工具调用所属回合（事件流无记录 ⇒ null） */
export function resolveToolCallTurn(
  events: readonly LiriEvent[],
  toolCallId: string
): number | null {
  return resolveToolCallTurns(events).get(toolCallId) ?? null;
}
