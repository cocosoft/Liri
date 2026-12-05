// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 会话装载侧 tool 结果解包（2026-12-05）。
 *
 * 历史重放把 `messages.jsonl` 的 tool 消息内容写成嵌套 `tool_result` 串；
 * `toChatMessageFromStored` 必须在装载时还原，避免嵌套 JSON 进入模型上下文。
 */
import { describe, expect, it } from 'bun:test';
import { toChatMessageFromStored } from '../../src/chat/manager/bootstrap';

const wrap = (value: string) =>
  JSON.stringify([{ type: 'tool_result', value, toolCallId: 'c1' }]);

function stored(role: string, content: unknown) {
  return {
    id: 'm1',
    role,
    content,
    timestamp: Date.now(),
    metadata: { toolCallId: 'c1' },
  } as never;
}

describe('toChatMessageFromStored：tool 结果解包', () => {
  it('字符串形态的嵌套包裹 ⇒ 还原最内层正文', () => {
    const msg = toChatMessageFromStored(
      's1',
      stored('tool', wrap(wrap('最内层结果')))
    );
    expect(msg.content).toBe('最内层结果');
  });

  it('数组形态（unified content 字段）⇒ 还原', () => {
    const msg = toChatMessageFromStored('s1', {
      id: 'm2',
      role: 'tool',
      content: [{ type: 'tool_result', content: wrap('数组结果') }],
      timestamp: Date.now(),
      metadata: { toolCallId: 'c2' },
    } as never);
    expect(msg.content).toBe('数组结果');
  });

  it('非 tool 角色不解包（避免误伤正文）', () => {
    const raw = wrap('不应解包');
    const msg = toChatMessageFromStored('s1', stored('assistant', raw));
    expect(msg.content).toBe(raw);
  });
});
