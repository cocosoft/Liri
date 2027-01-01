/**
 * T7：稳定分页 cursor / projectionRevision 与跨会话/scope 校验。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { SessionMessagesRead } from '@openliri/service/runtime/api/sessionMessagesRead';
import { setSessionGatewayKernelReadProvider } from '@modules/session';
import type { TestEventLog as EventLogStorage } from '../helpers/TestEventLog';
import type { LiriEvent } from '@modules/session/types/events.js';
import type { ChatManager } from '@modules/chat';
import type { SessionManager } from '@modules/session/types/session.js';

const SID = 'session_cursor_test';

function ev(seq: number, content: string): LiriEvent {
  return {
    type: 'user/message',
    seq,
    time: seq,
    sessionId: SID,
    data: { content, messageId: `u${seq}` },
  } as unknown as LiriEvent;
}

const EVENTS: LiriEvent[] = [1, 2, 3, 4, 5].map((seq) =>
  ev(seq, `message-${seq}`)
);

afterEach(() => setSessionGatewayKernelReadProvider(null));

function makeSubject(events: LiriEvent[] = EVENTS): SessionMessagesRead {
  setSessionGatewayKernelReadProvider(() => ({
    readSessionEvents: async (sessionId) =>
      sessionId === SID ? events : null,
  }));
  const eventLog = {
    exists: () => true,
    getTailSeq: async () => events.at(-1)?.seq ?? 0,
    read: async () => events,
  } as unknown as EventLogStorage;
  const chatManager = {
    _getOrCreateEventLog: () => eventLog,
    getSessionGateway: () => ({ getMessages: async () => [] }),
  };
  return new SessionMessagesRead({
    getChatManager: () => chatManager as unknown as ChatManager,
    getSessionManager: () =>
      ({ getSession: () => undefined }) as unknown as SessionManager,
    getFilterDeletedRanges: () => (_sid, msgs) => msgs,
  });
}

describe('历史消息稳定分页 cursor（T7）', () => {
  test('首次页返回 revision/nextCursor；按 cursor 翻页不重复不遗漏', async () => {
    const subject = makeSubject();
    const page1 = await subject.getSessionMessages(SID, { limit: 2 });
    expect(page1.messages.at(-1)?.id).toBe('u5');
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeTruthy();
    expect(page1.projectionRevision).toBeTruthy();

    const collected: string[] = [];
    let cursor: string | undefined = page1.nextCursor;
    collected.push(...page1.messages.map((m) => m.id));
    while (cursor) {
      const page = await subject.getSessionMessages(SID, {
        limit: 2,
        cursor,
      } as never);
      collected.push(...page.messages.map((m) => m.id));
      expect(page.projectionRevision).toBeTruthy();
      cursor = page.hasMore ? page.nextCursor : undefined;
    }
    expect(new Set(collected).size).toBe(collected.length);
    expect([...collected].sort()).toEqual(['u1', 'u2', 'u3', 'u4', 'u5']);
  });

  test('跨会话/损坏 cursor 与 scope 不匹配被明确拒绝（invalid_cursor）', async () => {
    const subject = makeSubject();
    const page1 = await subject.getSessionMessages(SID, { limit: 2 });
    expect(page1.nextCursor).toBeTruthy();

    await expect(
      subject.getSessionMessages('session_other', {
        limit: 2,
        cursor: page1.nextCursor!,
      } as never)
    ).rejects.toThrow(/invalid_cursor/);
    await expect(
      subject.getSessionMessages(SID, {
        limit: 2,
        cursor: '%%not-base64%%',
      } as never)
    ).rejects.toThrow(/invalid_cursor/);
    await expect(
      subject.getSessionMessages(SID, {
        limit: 2,
        cursor: page1.nextCursor!,
        includeTaskMessages: true,
      } as never)
    ).rejects.toThrow(/invalid_cursor/);
  });
});
