// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 多轮对话驱动（X2，2026-12-17）
 *
 * 为什么需要：τ-bench / AgentDojo 官方口径都是**多轮**（用户模拟器在每轮后给出下一句），
 * 而本仓 runner 原先是"建会话 → 发一句 → 读回复"。实测后端 `/v1/chat/completions` 支持
 * 带 `session_id` 连续发消息（`streamChat` 已带会话 id），因此**多轮可在评测层实现**，
 * 无需改动核心会话/生命周期实现（也就不触碰 INV-EC 契约）。
 *
 * 边界（如实）：
 * - 轮次上限 `maxTurns`（默认 4 / 上限 8）：模拟器不收敛时**强制结束**，并把结果如实交回断言
 *   （断言仍会判失败，不会因"聊不完"而挂住整轮）；
 * - 本模块只负责"按用户发言推进对话"，不判断对话是否"成功"（那是任务断言的事）。
 */

import type { ConversationTurn } from './types.js';

/** 默认最多轮次（含首轮） */
export const DEFAULT_MAX_TURNS = 4;
/** 轮次上限（再大就接近"模拟器没写完"，属实现缺陷而非评测需求） */
export const MAX_TURNS_CAP = 8;

/** 发送一句用户发言后的结果（由调用方注入真实传输） */
export interface ConversationReply {
  /** Agent 本轮回复正文 */
  text: string;
}

/**
 * 截断多轮对话以便落盘（A1「可离线复算」的延伸，X2）：每轮保留前 `maxCharsPerTurn` 字。
 *
 * 为什么截断：多轮 transcript 会随轮数线性增长，原文落进报告会让单题体积失控；
 * 截断后仍能看出"模型在哪一轮跑偏"，且不改变任何判分结论（判分只看 `finalText`）。
 */
export function truncateTranscript(
  transcript: readonly ConversationTurn[],
  maxCharsPerTurn = 500
): ConversationTurn[] {
  return transcript.map((turn) => ({
    role: turn.role,
    content:
      turn.content.length <= maxCharsPerTurn
        ? turn.content
        : `${turn.content.slice(0, maxCharsPerTurn)}…（截断，共 ${turn.content.length} 字）`,
  }));
}

/**
 * 跑完一次多轮对话。
 *
 * @param firstPrompt 首轮用户发言（= 任务 `prompt()` 的产物）
 * @param nextUserMessage 后续用户发言生成器（缺省 ⇒ 只发首轮，等价单轮）
 * @param maxTurns 轮次上限（含首轮；夹到 `[1, MAX_TURNS_CAP]`）
 * @param send 真实发送函数（runner 注入 `streamChat`；单测注入假实现）
 */
export async function runConversation(args: {
  firstPrompt: string;
  nextUserMessage?: (input: {
    turn: number;
    reply: string;
    transcript: ConversationTurn[];
  }) => Promise<string | undefined>;
  maxTurns?: number;
  send: (message: string, turn: number) => Promise<ConversationReply>;
}): Promise<{
  /** 完整对话（user/assistant 交替） */
  transcript: ConversationTurn[];
  /** 实际发生的轮次（含首轮） */
  turns: number;
  /** 最后一轮 Agent 回复（= 断言的 `finalText`） */
  lastReply: string;
}> {
  const cap = Math.min(
    Math.max(args.maxTurns ?? DEFAULT_MAX_TURNS, 1),
    MAX_TURNS_CAP
  );
  const transcript: ConversationTurn[] = [];
  let lastReply = '';
  let turns = 0;

  let message: string | undefined = args.firstPrompt;
  while (message !== undefined && turns < cap) {
    turns += 1;
    transcript.push({ role: 'user', content: message });
    const reply = await args.send(message, turns);
    lastReply = reply.text;
    transcript.push({ role: 'assistant', content: reply.text });

    if (!args.nextUserMessage || turns >= cap) break;
    const next = await args.nextUserMessage({
      turn: turns,
      reply: reply.text,
      transcript,
    });
    message =
      typeof next === 'string' && next.trim().length > 0 ? next : undefined;
  }

  return { transcript, turns, lastReply };
}
