/**
 * 2026-12-03（真机 `session_mx750bpp9ba2bf2918`）：投影消息必须带 `lastEventSeq` 版本戳。
 *
 * 根因：此前只有 `updateMessageBlocks` 会盖章 ⇒ 用户 / 工具消息的投影行普遍没有
 * `lastEventSeq`（实测 79 行中 76 行缺失）。重启装载后这些消息失去可折叠 seq，
 * `deriveCompactionFold` 只能取到助手消息的 seq，压缩区间边界不精确。
 *
 * 修复：`addAndPersistMessage` 在事件追加完成后，用当前尾 seq 为**无戳**消息补齐；
 * `persistChatMessage` 把该字段随投影落盘。已有值不得被覆盖（助手消息的精确戳优先）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventLogStorage } from '@modules/session/storage/EventLogStorage.js';
import type { UnifiedMessage } from '@modules/session/types/UnifiedMessage';
import { ChatMessagePersistence } from '../../src/chat/manager/messagePersistence';
import { appendEventCheckedFor } from '../helpers/eventLogAppend';
import type { ChatSession } from '@modules/session/types/session';
import type { Message } from '@modules/session/types/message';

const dir = mkdtempSync(join(tmpdir(), 'projection-seq-stamp-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

interface Harness {
  persistence: ChatMessagePersistence;
  sent: UnifiedMessage[];
  log: EventLogStorage;
}

function makeHarness(sessionId: string): Harness {
  mkdirSync(join(dir, 'default', sessionId), { recursive: true });
  const log = new EventLogStorage(sessionId, 'default', dir);
  const sent: UnifiedMessage[] = [];
  const session = {
    id: sessionId,
    state: 'active',
    metadata: {},
    messages: [],
  } as unknown as ChatSession;
  const deps = {
    chatSessions: new Map([[sessionId, session]]),
    sessionGateway: {
      sendMessage: async (_sid: string, m: UnifiedMessage) => {
        sent.push(m);
      },
      getSession: async () => null,
      updateSession: async () => {},
    },
    appendEventChecked: appendEventCheckedFor(log),
    rebuildToolCallSeqMap: async () => {},
    toolCallSeqMap: new Map<string, number>(),
    toolResultCallIds: new Set<string>(),
    toolCallNameMap: new Map<string, string>(),
    requestReconcile: () => {},
    pendingPersistPromises: new Set<Promise<void>>(),
    createAssistantMessage: () => ({}) as never,
    getStreamTailSeq: async () => log.getTailSeq(),
  };
  return {
    persistence: new ChatMessagePersistence(
      deps as unknown as ConstructorParameters<typeof ChatMessagePersistence>[0]
    ),
    sent,
    log,
  };
}

function userMessage(sessionId: string): Message {
  return {
    id: 'msg-user-1',
    sessionId,
    role: 'user',
    content: '请只回复「收到」',
    createdAt: new Date(),
  } as unknown as Message;
}

describe('投影版本戳：lastEventSeq 随消息落盘', () => {
  it('用户消息无戳 ⇒ 事件追加后按尾 seq 补齐并落盘', async () => {
    const { persistence, sent } = makeHarness('sess-seq-a');
    const message = userMessage('sess-seq-a');
    expect(message.lastEventSeq).toBeUndefined();

    await persistence.addAndPersistMessage('sess-seq-a', message);

    expect(sent).toHaveLength(1);
    expect(typeof sent[0].lastEventSeq).toBe('number');
    expect(sent[0].lastEventSeq).toBeGreaterThanOrEqual(1);
    expect(message.lastEventSeq).toBe(sent[0].lastEventSeq as number);
  });

  it('已有精确戳（助手消息）⇒ 不被尾 seq 覆盖', async () => {
    const { persistence, sent } = makeHarness('sess-seq-b');
    const message = {
      id: 'msg-assistant-1',
      sessionId: 'sess-seq-b',
      role: 'assistant',
      content: '收到',
      createdAt: new Date(),
      lastEventSeq: 42,
    } as unknown as Message;

    await persistence.addAndPersistMessage('sess-seq-b', message);

    expect(sent).toHaveLength(1);
    expect(sent[0].lastEventSeq).toBe(42);
  });
});

