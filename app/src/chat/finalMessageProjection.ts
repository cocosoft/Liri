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

import type { Message } from '@modules/session/types/message.js';
import { buildLessonChecklist, getAppliedLessons } from '@modules/tasks';
import {
  SUCCESS_TURN_REASONS,
  type TerminationOutput,
} from './terminationOutput';
import { inheritToolCallDeclarations } from './utils/toolCallDeclarations.js';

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
