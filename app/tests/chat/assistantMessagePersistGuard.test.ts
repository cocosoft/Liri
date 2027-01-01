// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P0-1（2026-12-21，真机 `session_mxvmza7x1282ff157b` 空回复）：
 * 出口助手消息的**终态**必须能落盘，且载荷未变时不重复写盘 / 重复追加事件。
 *
 * 现场：工具轮在首个 act 前已落盘 assistant 早期快照（content=''，仅 tool_calls），
 * 最终正文只回写到内存对象与事件流；`streamFinalize` 曾按 id 判「已持久化」直接跳过，
 * 导致 `messages.jsonl` 仍是空正文早期快照 ⇒ 重载后空回复。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from '@modules/session/types/message';
import type { ChatSession } from '@modules/session/types/session';
import type { UnifiedMessage } from '@modules/session/types/UnifiedMessage';
import { DataSessionStatus } from '@openliri/kernel';
import { EventLogStorage } from '@modules/session/storage/EventLogStorage';
import { ChatMessagePersistence } from '../../src/chat/manager/messagePersistence';
import { appendEventCheckedFor } from '../helpers/eventLogAppend';

const dir = mkdtempSync(join(tmpdir(), 'final-assistant-persist-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function makeHarness(sid: string) {
  mkdirSync(join(dir, 'default', sid), { recursive: true });
  const log = new EventLogStorage(sid, 'default', dir);
  const sent: UnifiedMessage[] = [];
  const session = {
    id: sid,
    state: DataSessionStatus.ACTIVE,
    metadata: { title: 't', model: 'm-model', lastActivityAt: new Date() },
    messages: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  } as unknown as ChatSession;
  const persistence = new ChatMessagePersistence({
    chatSessions: new Map([[sid, session]]),
    sessionGateway: {
      sendMessage: async (_sid: string, message: UnifiedMessage) => {
        sent.push(message);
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
  } as unknown as ConstructorParameters<typeof ChatMessagePersistence>[0]);
  return { persistence, log, session, sent };
}

describe('P0-1：工具轮早期快照后，终态正文仍能落盘', () => {
  it('同一消息内存正文更新后再次落盘会追加终态快照；未变化则幂等跳过', async () => {
    const { persistence, log, sent } = makeHarness('sess-final-assistant');

    // 1) 早期快照：工具轮首个 act 前落盘（content=''，仅 tool_calls）
    const message = {
      id: 'msg-assistant-1',
      role: 'assistant',
      sessionId: 'sess-final-assistant',
      content: '',
      finishReason: 'tool_calls',
      metadata: {
        __streamedEventsWritten: true,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'bash', arguments: '{}' },
          },
        ],
      },
      blocks: [{ id: 'b-tool', type: 'tool_call', content: '' }],
      createdAt: new Date(1000),
      updatedAt: new Date(1000),
    } as unknown as Message;
    await persistence.addAndPersistMessage('sess-final-assistant', message);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.content).toBe('');

    // 2) 终态：工具轮结束后同一对象回写最终正文（真实形态：blocks 可能仍是旧快照）
    message.content = '这是最终分析答案';
    message.finishReason = 'stop';
    await persistence.addAndPersistMessage('sess-final-assistant', message);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.content).toBe('这是最终分析答案');

    // 3) 载荷未变再投递：不得重复追加投影行，也不得重复追加事件
    const tailBefore = await log.getTailSeq();
    await persistence.addAndPersistMessage('sess-final-assistant', message);
    expect(sent).toHaveLength(2);
    expect(await log.getTailSeq()).toBe(tailBefore);
  });
});

