// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-11（真机 `session_mxitw1z40a7eaab3f7`：同一条助手消息在 `messages.jsonl` 落 3 行）：
 * 磁盘写入幂等闸门依赖"载荷签名"判断是否重复。
 *
 * 签名必须满足：
 * - 同一载荷（正文 / blocks / metadata 键 / finishReason 都一样）⇒ 相同；
 * - 任一实质内容变化 ⇒ 不同（否则"补写 metadata"会被误跳过，磁盘丢内容）。
 */
import { describe, expect, it } from 'bun:test';
import { messagePersistSignature } from '../../src/chat/manager/messagePersistence';
import type { Message } from '@modules/session/types/message.js';

function msg(overrides: Partial<Message> = {}): Message {
  return {
    id: 'm-1',
    role: 'assistant',
    content: '你好，我是 Liri',
    createdAt: new Date(1),
    ...overrides,
  } as Message;
}

describe('messagePersistSignature：重复落盘判据', () => {
  it('同一载荷（含 lastEventSeq 已盖章）⇒ 签名不变', () => {
    const first = messagePersistSignature(msg());
    const second = messagePersistSignature(
      msg({ lastEventSeq: 42 } as Partial<Message>)
    );
    expect(second).toBe(first);
  });

  it('正文变化 ⇒ 签名变化（补写不会被跳过）', () => {
    expect(messagePersistSignature(msg({ content: '另一段回复' }))).not.toBe(
      messagePersistSignature(msg())
    );
  });

  it('metadata 键变化（如补 terminationReason）⇒ 签名变化', () => {
    expect(
      messagePersistSignature(
        msg({ metadata: { terminationReason: 'exploration_fatigue' } })
      )
    ).not.toBe(messagePersistSignature(msg()));
  });

  it('blocks 类型序列变化 ⇒ 签名变化', () => {
    expect(
      messagePersistSignature(msg({ blocks: [{ type: 'tool_call' }] as never }))
    ).not.toBe(messagePersistSignature(msg()));
  });
});
