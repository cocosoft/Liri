// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-11（真机 `messages.jsonl` 同 id 双行）：
 * 出口消息落盘判据必须按 **id**、与位置无关。
 *
 * 现场：`session_mxiptvvjad3b3d37a3` / `session_mxhtsz9ea02caf5fca` 各有一组助手消息
 * 同 id、同正文重复落盘 —— 收尾前插入了 `pdca-mode` 提示，让"最后一条是否就是它"的
 * 判据假阴性，同一条消息被追加第二次（内存按 id 去重，磁盘是追加写）。
 */
import { describe, expect, it } from 'bun:test';
import { isAssistantMessagePersisted } from '../../src/chat/manager/streamFinalize';

function sessionWith(ids: string[]) {
  return { messages: ids.map((id) => ({ id }) as never) };
}

describe('isAssistantMessagePersisted：按 id 判定，不看位置', () => {
  it('该消息是最后一条 ⇒ 已落盘', () => {
    expect(isAssistantMessagePersisted(sessionWith(['a', 'b']), 'b')).toBe(
      true
    );
  });

  it('该消息不在末尾（收尾前插入了别的消息）⇒ 仍判已落盘（原缺陷点）', () => {
    expect(
      isAssistantMessagePersisted(
        sessionWith(['a', 'assistant-1', 'hint']),
        'assistant-1'
      )
    ).toBe(true);
  });

  it('会话里没有该消息 ⇒ 未落盘（需要写入）', () => {
    expect(
      isAssistantMessagePersisted(sessionWith(['a', 'hint']), 'assistant-1')
    ).toBe(false);
  });
});
