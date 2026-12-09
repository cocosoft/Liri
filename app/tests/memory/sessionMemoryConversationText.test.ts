// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 会话记忆提炼文本（2026-12-09）
 *
 * 回归：工具型长轮的尾部几乎全是工具结果，提炼文本必须排除工具消息并强制包含当前轮。
 */
import { describe, expect, it } from 'bun:test';
import { buildMemoryConversationText } from '../../src/chat/services/SessionMemoryManager';

describe('会话记忆提炼对话文本', () => {
  it('工具结果不进入提炼文本，且当前轮必被包含', () => {
    const messages = [
      { role: 'user', content: '第一问' },
      { role: 'assistant', content: '第一答' },
      ...Array.from({ length: 17 }, (_, i) => ({
        role: 'tool',
        content: `tool-${i}`,
      })),
    ];
    const text = buildMemoryConversationText(messages, '第二问', '第二答');
    expect(text).toContain('[user]: 第二问');
    expect(text).toContain('[assistant]: 第二答');
    expect(text).toContain('[user]: 第一问');
    expect(text).not.toContain('[tool]');
  });

  it('当前轮已在历史尾部时不重复追加', () => {
    const messages = [
      { role: 'user', content: 'A' },
      { role: 'assistant', content: 'B' },
      { role: 'user', content: 'Q' },
      { role: 'assistant', content: 'R' },
    ];
    const text = buildMemoryConversationText(messages, 'Q', 'R');
    expect(text.match(/\[user\]: Q/g)).toHaveLength(1);
    expect(text.match(/\[assistant\]: R/g)).toHaveLength(1);
  });

  it('历史只保留最近 8 条 user/assistant，单条截断 500', () => {
    const messages = Array.from({ length: 12 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `${i}-` + 'x'.repeat(600),
    }));
    const text = buildMemoryConversationText(messages, 'now', 'ok');
    const lines = text.split('\n');
    // 8 条历史 + 当前 user + 当前 assistant
    expect(lines).toHaveLength(10);
    expect(text).not.toContain('[user]: 0-');
    expect(text).not.toContain('[assistant]: 1-');
    for (const line of lines.slice(0, 8)) {
      expect(line.length).toBeLessThanOrEqual(520);
    }
  });

  it('当前轮回复超过 500 字时仍按同一截断口径去重', () => {
    const longReply = 'y'.repeat(1200);
    const messages = [
      { role: 'user', content: 'Q' },
      { role: 'assistant', content: longReply },
    ];
    const text = buildMemoryConversationText(messages, 'Q', longReply);
    // 历史条目截 500、当前轮保留 1500；比较口径不一致会重复追加两次
    expect(text.match(/\[assistant\]:/g)).toHaveLength(1);
    expect(text.match(/\[user\]: Q/g)).toHaveLength(1);
  });
});
