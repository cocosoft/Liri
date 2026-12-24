// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * questionResume —— 「答复触发续跑」的持久化定位（L4，2026-12-12）
 *
 * **职责（单一）**：给定 `sessionId + questionId`，在**事件日志**里确认这条提问是否仍挂起，
 * 并取回它所属的工具调用 id（续跑重放该调用时注入用户答案）。
 *
 * **事实源**：事件日志（`assistant/question.toolCallId` 由 `agentInteraction.suspendForQuestion`
 * 落盘）——不在内存里另存一份"待答提问"，重启后同样可用。
 *
 * **判定复用**：`findPendingSuspension`（与启动恢复的挂起清单投影同一实现，不另写一套口径）。
 */

import type { EventLogStorage } from '@modules/session';
import type { LiriEvent } from '@modules/session/types/events';
import { findPendingSuspension } from '../services/pendingSuspensions';

/**
 * 事件扫描窗口（条）。
 *
 * 与 `manager/recovery.ts` 的挂起扫描同量级：一次提问必然落在**未收口轮**的尾部，
 * 超出窗口即视为无法定位（如实返回 `undefined`，由调用方退回"只落盘不续跑"）。
 */
export const QUESTION_SCAN_EVENT_WINDOW = 2000;

/**
 * 查找仍挂起的提问对应的工具调用 id。
 *
 * @returns 未挂起 / 已解析 / 已收口 / 旧事件无 `toolCallId` ⇒ `undefined`
 */
export function findPendingQuestionToolCallIdInEvents(
  events: readonly LiriEvent[],
  sessionId: string,
  questionId: string
): string | undefined {
  const pending = findPendingSuspension(events, questionId, { sessionId });
  return pending?.toolCallId;
}

export async function findPendingQuestionToolCallId(
  log: EventLogStorage,
  sessionId: string,
  questionId: string
): Promise<string | undefined> {
  const tailSeq = await log.getTailSeq();
  const events = await log.read({
    fromSeq: Math.max(1, tailSeq - QUESTION_SCAN_EVENT_WINDOW),
    types: [
      'turn/start',
      'turn/end',
      'assistant/question',
      'user/message',
      'assistant/status',
    ],
  });
  return findPendingQuestionToolCallIdInEvents(events, sessionId, questionId);
}
