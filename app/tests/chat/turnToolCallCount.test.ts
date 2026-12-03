/**
 * 2026-12-03（真机 `session_mx750bpp9ba2bf2918`）：会话记忆的工具调用计数口径。
 *
 * 原实现取「最终响应」的 `tool_calls.length` ⇒ 多轮工具循环下恒为 0。
 * 现按本轮（最后一条 user 之后）的工具结果计数，并按 `toolCallId` 去重。
 */
import { describe, expect, it } from 'bun:test';

import { MessageRole } from '@modules/session/types/message.js';
import { countTurnToolCalls } from '../../src/chat/utils/messages.js';

interface FakeMessage {
  role: string;
  content?: string;
  toolCallId?: string;
  metadata?: { toolCallId?: string };
}

const asMessages = (list: FakeMessage[]) =>
  list as unknown as Parameters<typeof countTurnToolCalls>[0];

describe('countTurnToolCalls', () => {
  it('只统计最后一条 user 之后的工具结果', () => {
    const count = countTurnToolCalls(
      asMessages([
        { role: MessageRole.USER },
        { role: MessageRole.TOOL, toolCallId: 'call_prev' },
        { role: MessageRole.ASSISTANT },
        { role: MessageRole.USER },
        { role: MessageRole.TOOL, toolCallId: 'call_a' },
        { role: MessageRole.ASSISTANT },
        { role: MessageRole.TOOL, toolCallId: 'call_b' },
      ])
    );
    expect(count).toBe(2);
  });

  it('同一 toolCallId 的占位与重放结果只记一次', () => {
    const count = countTurnToolCalls(
      asMessages([
        { role: MessageRole.USER },
        { role: MessageRole.TOOL, toolCallId: 'call_a' },
        { role: MessageRole.TOOL, toolCallId: 'call_a' },
      ])
    );
    expect(count).toBe(1);
  });

  it('兼容 metadata.toolCallId，缺 id 时按条计数', () => {
    const count = countTurnToolCalls(
      asMessages([
        { role: MessageRole.USER },
        { role: MessageRole.TOOL, metadata: { toolCallId: 'call_m' } },
        { role: MessageRole.TOOL },
        { role: MessageRole.TOOL },
      ])
    );
    expect(count).toBe(3);
  });

  it('无 user 消息（工具型合成会话）⇒ 统计全部工具结果', () => {
    const count = countTurnToolCalls(
      asMessages([
        { role: MessageRole.TOOL, toolCallId: 'call_a' },
        { role: MessageRole.TOOL, toolCallId: 'call_b' },
      ])
    );
    expect(count).toBe(2);
  });

  it('非 tool 角色不计入', () => {
    const count = countTurnToolCalls(
      asMessages([
        { role: MessageRole.USER },
        { role: MessageRole.ASSISTANT },
        { role: MessageRole.SYSTEM },
      ])
    );
    expect(count).toBe(0);
  });
});
