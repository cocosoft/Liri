// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 本轮已注入教训的**进程内**登记（P2，2026-12-07）
 *
 * 用途：让「工具执行前提示」与「收尾检查清单」知道**本轮模型实际看到了哪些教训**，
 * 而不必在每处重新读台账 / 重新推导。
 *
 * 纪律：
 * - 只存摘要（id / mistake / correction / tools），不存用户原文；
 * - 进程内、按会话覆盖：每次系统提示词装配都会重写本会话的登记（无选中 ⇒ 清空）；
 * - 带 TTL：超过 `LESSON_APPLIED_TTL_MS` 未更新 ⇒ 视为过期（防进程长期运行后的陈旧提示）。
 */

import { MS_PER_HOUR } from '@openliri/infra/constants';
import type { Lesson } from './lessons';

/** 登记有效期（2 小时；一个会话的连续轮次远小于该值） */
export const LESSON_APPLIED_TTL_MS = MS_PER_HOUR * 2;

/** 一条"本轮已注入"的教训摘要（不落盘） */
export interface AppliedLessonSummary {
  id: string;
  mistake: string;
  correction: string;
  /** 触发工具（用于工具执行前提示匹配） */
  tools: string[];
}

interface AppliedRecord {
  lessons: AppliedLessonSummary[];
  at: number;
}

const appliedBySession = new Map<string, AppliedRecord>();

/** 记录 / 覆盖本会话本轮注入的教训（无 sessionId 时不做任何事） */
export function recordLessonApplication(
  sessionId: string | undefined,
  lessons: readonly Lesson[],
  now: number = Date.now()
): void {
  if (!sessionId) return;
  appliedBySession.set(sessionId, {
    lessons: lessons.map((lesson) => ({
      id: lesson.id,
      mistake: lesson.mistake,
      correction: (lesson.correction ?? '').trim(),
      tools: [...(lesson.trigger.tools ?? [])],
    })),
    at: now,
  });
}

/** 读取本会话本轮注入的教训（TTL 外 ⇒ 空） */
export function getAppliedLessons(
  sessionId: string | undefined,
  now: number = Date.now()
): readonly AppliedLessonSummary[] {
  if (!sessionId) return [];
  const record = appliedBySession.get(sessionId);
  if (!record) return [];
  if (now - record.at > LESSON_APPLIED_TTL_MS) {
    appliedBySession.delete(sessionId);
    return [];
  }
  return record.lessons;
}

/** 清空本会话的注入登记（本轮无教训 / 关闭开关时调用） */
export function clearLessonApplication(sessionId: string | undefined): void {
  if (!sessionId) return;
  appliedBySession.delete(sessionId);
}

/** 测试用：清空全部登记 */
export function resetLessonApplicationsForTest(): void {
  appliedBySession.clear();
}
