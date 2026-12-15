// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * A1 T3 — 挂起清单投影（纯函数，独立模块便于单测）
 *
 * **单一事实源 = 事件日志**（`.trae/specs/a1-fail-closed-pending-queue.md` §4.1，Q1 裁定①）：
 * 本函数从某会话的事件流重建"仍挂起的提问"清单，不新造第四套容器。
 *
 * **判定（CS02：结构化配对，不匹配文案）**：
 *   - 提问项 = `assistant/question.questionId`；
 *   - 已解析 = 其后出现 ①带同 `questionId` 的 `user/message`（用户答复），
 *     或 ②带同 `questionId` 的 `assistant/status`（fail-closed 结算标记）；
 *   - 仅在**未闭合的 turn** 内才可能挂起：按 turn 分段后取所有无同 turn `turn/end` 的段
 *     （P0-1 / B15：不再只看最后一个 `turn/start` 尾部，避免新轮叠加后旧挂起轮在投影里消失）；
 *     已闭合轮内的提问视为已解析/随轮结束放弃。
 *
 * ⚠️ 本模块只做投影（纯函数，无 IO）；启动重建与结算见 `chat/manager/recovery.ts`。
 */

import type { LiriEvent } from '@modules/session/types/events';
import { STATUS_TYPE } from '@shared/types';

/** 挂起项（清单条目） */
export interface PendingSuspension {
  kind: 'question';
  sessionId: string;
  /** 挂起项引用 id（= questionId） */
  refId: string;
  /** 问题原文（供结算文案；缺失时为空串） */
  question: string;
  /** 提问事件时间（epoch ms） */
  askedAt: number;
  /** 结算截止时间 = askedAt + timeoutMs */
  deadline: number;
  /**
   * L4（2026-12-12）：本次提问所属的工具调用 id（`assistant/question.toolCallId`）。
   *
   * 缺失（旧事件 / 决策门控提问）⇒ `undefined`，调用方不得据此推断"无挂起"。
   */
  toolCallId?: string;
}

/** 默认挂起超时（ms）：与 `NegotiationState.timeoutMs` 默认值一致（5 分钟） */
export const DEFAULT_SUSPENSION_TIMEOUT_MS = 5 * 60_000;

/**
 * 结算事件的状态子类型（`assistant/status.statusType` / status chunk 共用）。
 *
 * ⚠️ 单一事实来源 = 共享契约 `STATUS_TYPE`（见 `shared/types/status-types.ts`；
 * GR01 基础设施复用，禁止本处另起字面量）。
 */
export const SUSPENSION_SETTLED_STATUS_TYPE: string =
  STATUS_TYPE.SUSPENSION_SETTLED;

/**
 * 从事件流投影出**仍挂起**的提问清单。
 *
 * @param events 某会话的完整（或尾段足够长的）事件流，按 seq 升序
 * @param opts.sessionId 会话 id（写入清单条目）
 * @param opts.timeoutMs 挂起超时阈值（默认 {@link DEFAULT_SUSPENSION_TIMEOUT_MS}）
 * @returns 仍挂起的提问；无挂起时返回空数组
 */
export function projectPendingSuspensions(
  events: readonly LiriEvent[],
  opts: { sessionId: string; timeoutMs?: number }
): PendingSuspension[] {
  // 1. 按 turn/start 分段，并全局收集已闭合的 turn 号（支持重叠 turn 的历史日志）
  const segments: Array<{ turn: number | null; events: LiriEvent[] }> = [];
  const endedTurns = new Set<number>();
  let current: { turn: number | null; events: LiriEvent[] } | null = null;
  let sawTurnStart = false;
  for (const e of events) {
    if (e.type === 'turn/start') {
      sawTurnStart = true;
      const raw = (e.data as { turn?: unknown } | undefined)?.turn;
      const turn = typeof raw === 'number' && raw > 0 ? raw : null;
      current = { turn, events: [e] };
      segments.push(current);
    } else if (e.type === 'turn/end') {
      const raw = (e.data as { turn?: unknown } | undefined)?.turn;
      if (typeof raw === 'number' && raw > 0) endedTurns.add(raw);
      if (current) current.events.push(e);
    } else if (current) {
      current.events.push(e);
    } else {
      current = { turn: null, events: [e] };
      segments.push(current);
    }
  }

  // 2. 取所有未闭合轮的事件段；无任何 turn 事件时沿用"整段、遇 turn/end 即收口"旧口径
  const openSegments = sawTurnStart
    ? segments.filter((seg) => seg.turn !== null && !endedTurns.has(seg.turn))
    : events.some((e) => e.type === 'turn/end')
      ? []
      : [{ turn: null, events: [...events] }];
  if (openSegments.length === 0) return [];
  const openEvents = openSegments.flatMap((seg) => seg.events);

  // 3. 收集未闭合轮中的提问 + 全局解析标记（结构化 id 配对）
  const askedAtById = new Map<
    string,
    { askedAt: number; question: string; toolCallId?: string }
  >();
  const resolvedIds = new Set<string>();
  for (const e of openEvents) {
    if (e.type !== 'assistant/question') continue;
    const d = e.data as {
      questionId?: string;
      question?: string;
      toolCallId?: string;
    };
    if (typeof d.questionId === 'string' && d.questionId.length > 0) {
      if (!askedAtById.has(d.questionId)) {
        askedAtById.set(d.questionId, {
          askedAt: e.time,
          question: d.question ?? '',
          toolCallId:
            typeof d.toolCallId === 'string' && d.toolCallId.length > 0
              ? d.toolCallId
              : undefined,
        });
      }
    }
  }
  for (const e of events) {
    if (e.type !== 'user/message' && e.type !== 'assistant/status') continue;
    const d = e.data as { questionId?: string };
    if (typeof d.questionId === 'string' && d.questionId.length > 0) {
      resolvedIds.add(d.questionId);
    }
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_SUSPENSION_TIMEOUT_MS;
  const pending: PendingSuspension[] = [];
  for (const [questionId, meta] of askedAtById) {
    if (resolvedIds.has(questionId)) continue;
    pending.push({
      kind: 'question',
      sessionId: opts.sessionId,
      refId: questionId,
      question: meta.question,
      askedAt: meta.askedAt,
      deadline: meta.askedAt + timeoutMs,
      ...(meta.toolCallId ? { toolCallId: meta.toolCallId } : {}),
    });
  }
  // 稳定顺序：按提问时间升序（清单可复现）
  pending.sort((a, b) => a.askedAt - b.askedAt);
  return pending;
}

/**
 * L4（2026-12-12）：定位**指定的**仍挂起提问（按 questionId 精确匹配）。
 *
 * 与清单投影同一实现（不另写一套判定）：答复到达而进程内等待者已不在时，
 * 调用方据此确认"这次回答确实对应一条仍挂起的提问"，并取回要重放的调用 id。
 */
export function findPendingSuspension(
  events: readonly LiriEvent[],
  questionId: string,
  opts: { sessionId: string; timeoutMs?: number }
): PendingSuspension | undefined {
  return projectPendingSuspensions(events, opts).find(
    (item) => item.refId === questionId
  );
}

/** 单条挂起项的 fail-closed 结算动作（纯决策，供 IO 层落盘） */
export interface SuspensionSettlement {
  questionId: string;
  /** 是否因**超时**（now ≥ deadline）结算；false = 无恢复通道（会话中断） */
  expired: boolean;
  /** 面向用户的结算文案 */
  content: string;
}

/**
 * A1 T4：计算一条挂起项的**结算动作**（纯函数）。
 *
 * 依据 `deadline` 区分"超时结算"与"无恢复通道结算"（spec §4.3 两场景），
 * 文案对用户可见（不静默）。IO 落盘由 `chat/manager/recovery.ts` 负责。
 */
export function planSuspensionSettlement(
  item: PendingSuspension,
  now: number
): SuspensionSettlement {
  const expired = now >= item.deadline;
  const reason = expired ? '已超时' : '会话中断后无恢复通道';
  return {
    questionId: item.refId,
    expired,
    content: `上一条提问${reason}，已按 fail-closed 结算（未获回答）：${
      item.question || item.refId
    }`,
  };
}
