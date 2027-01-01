/**
 * SESS-15（2026-12-20）：落盘幂等签名必须在载荷改写之后判定。
 *
 * 原实现先按「改写前」载荷算签名并登记，随后才做工具结果缩容 / assistant model 回填；
 * 同一消息对象再次落盘时签名与登记值必不相同 ⇒ 判为「新载荷」重复追加（同 id 多行）。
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

const dir = mkdtempSync(join(tmpdir(), 'msg-persist-mutation-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('SESS-15：载荷改写后仍保持落盘幂等', () => {
  it('assistant 补 model 后，同一消息对象再次落盘不再追加', async () => {
    const sid = 'sess-mutation';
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

    const message = {
      id: 'msg-mutation-1',
      role: 'assistant',
      sessionId: sid,
      content: '你好',
      blocks: [{ id: 'b1', type: 'text', content: '你好' }],
      createdAt: new Date(1000),
      updatedAt: new Date(1000),
    } as unknown as Message;

    await persistence.addAndPersistMessage(sid, message);
    // 第一次落盘时 model 回填改写了 metadata（载荷变化）
    expect(message.metadata?.model).toBe('m-model');
    await persistence.addAndPersistMessage(sid, message);

    expect(sent).toHaveLength(1);
  });
});

