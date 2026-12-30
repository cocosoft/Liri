// MIT License
// Copyright (c) 2026 190615273@qq.com

// isEmptyAssistantWithoutToolCalls — 空正文 assistant 消息过滤（避免污染 API 上下文）
import { describe, it, expect } from 'bun:test';
import { addLogHandler } from '@openliri/infra/monitoring';
import {
  extractVisibleMessageText,
  getLocalSession,
  isEmptyAssistantWithoutToolCalls,
} from '../../src/chat/services/ChatHelper';
import type { Message } from '@modules/session/types/message.js';

function asst(partial: Partial<Message>): Message {
  return { role: 'assistant', content: '', ...partial } as Message;
}

describe('isEmptyAssistantWithoutToolCalls', () => {
  it('跳过空正文且无 tool_calls 的 assistant 消息', () => {
    expect(isEmptyAssistantWithoutToolCalls(asst({ content: '' }))).toBe(true);
    expect(isEmptyAssistantWithoutToolCalls(asst({ content: '   ' }))).toBe(
      true
    );
  });

  it('保留有正文的 assistant 消息', () => {
    expect(isEmptyAssistantWithoutToolCalls(asst({ content: '你好' }))).toBe(
      false
    );
  });

  it('保留空正文但有 metadata.tool_calls 的 assistant 消息（工具轮次）', () => {
    expect(
      isEmptyAssistantWithoutToolCalls(
        asst({ metadata: { tool_calls: [{ id: 'tc-1' }] } })
      )
    ).toBe(false);
  });

  it('保留空正文但有消息级 tool_calls 的 assistant 消息', () => {
    expect(
      isEmptyAssistantWithoutToolCalls(asst({ tool_calls: [{ id: 'tc-1' }] }))
    ).toBe(false);
  });

  it('保留空正文但 metadata.tool_calls 为空数组时不保留', () => {
    expect(
      isEmptyAssistantWithoutToolCalls(asst({ metadata: { tool_calls: [] } }))
    ).toBe(true);
  });

  it('非 assistant 角色一律不判为空', () => {
    expect(
      isEmptyAssistantWithoutToolCalls({ role: 'user', content: '' } as Message)
    ).toBe(false);
    expect(
      isEmptyAssistantWithoutToolCalls({ role: 'tool', content: '' } as Message)
    ).toBe(false);
    expect(
      isEmptyAssistantWithoutToolCalls({
        role: 'system',
        content: '',
      } as Message)
    ).toBe(false);
  });

  it('B19 P1-C：blocks 仅 tool_call（无顶层 tool_calls）⇒ 不判为空', () => {
    expect(
      isEmptyAssistantWithoutToolCalls(
        asst({
          content: '',
          blocks: [{ type: 'tool_call', id: 'call_1' }],
        } as Partial<Message>)
      )
    ).toBe(false);
  });

  it('B19 P1-C：空串 text 块仍判为空（无可见正文）', () => {
    expect(
      isEmptyAssistantWithoutToolCalls(
        asst({
          content: '',
          blocks: [{ type: 'text', content: '' }],
        } as Partial<Message>)
      )
    ).toBe(true);
  });

  it('2026-12-06：content 为空但 blocks 有正文 ⇒ 不判为空（不再丢正文）', () => {
    expect(
      isEmptyAssistantWithoutToolCalls(
        asst({
          content: '',
          blocks: [{ type: 'text', content: '⏹ 已按你的请求停止本轮生成。' }],
        } as Partial<Message>)
      )
    ).toBe(false);
  });
});

describe('getLocalSession cache miss logging (#2737)', () => {
  it('可选缓存未命中返回 undefined 但不产生 warn 刷屏', () => {
    const logs: Array<{ level?: unknown; message?: unknown }> = [];
    const remove = addLogHandler((entry) => {
      logs.push(entry as { level?: unknown; message?: unknown });
    });
    try {
      const sessions = new Map();
      expect(getLocalSession(sessions, 'session-missing')).toBeUndefined();
      expect(getLocalSession(sessions, null)).toBeUndefined();
      expect(
        logs.filter(
          (entry) =>
            entry.level === 'warn' && entry.message === '缓存未命中'
        )
      ).toHaveLength(0);
    } finally {
      remove();
    }
  });

  it('缓存命中返回会话', () => {
    const session = { id: 'session-hit' } as never;
    const sessions = new Map([['session-hit', session]]);
    expect(getLocalSession(sessions, 'session-hit')).toBe(session);
  });
});

describe('extractVisibleMessageText', () => {
  it('content 非空 ⇒ 原样返回', () => {
    expect(extractVisibleMessageText({ content: '正文' })).toBe('正文');
  });

  it('content 为空 ⇒ 合并 blocks 的 text/code 正文', () => {
    expect(
      extractVisibleMessageText({
        content: '',
        blocks: [
          { type: 'text', content: '第一段' },
          { type: 'text', value: '第二段' },
          { type: 'tool_call', content: '不应包含' },
        ],
      })
    ).toBe('第一段\n第二段');
  });

  it('无正文 ⇒ 空串', () => {
    expect(extractVisibleMessageText({ content: '', blocks: [] })).toBe('');
  });
});
