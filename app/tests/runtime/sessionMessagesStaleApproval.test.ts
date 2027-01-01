/**
 * 真机 session_my00p24cd8447b8152：审批批准后，上一段助手消息上仍留着
 * 「⏸ 有工具调用正在等待你的审批…」占位文本；前端只清最后一条 assistant 的
 * `awaiting_approval` 标记，导致这条历史占位永久留在气泡里。
 *
 * 会话已无 pending 审批时，读路径应清理所有 assistant 消息上的陈旧占位与收尾标记。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { setSessionGatewayKernelReadProvider } from '@modules/session';
import { AWAITING_APPROVAL_NOTICE } from '@shared/types';
import { inboxManager } from '@openliri/service/runtime/InboxManager';
import { SessionMessagesRead } from '@openliri/service/runtime/api/sessionMessagesRead';
import type { TestEventLog as EventLogStorage } from '../helpers/TestEventLog';
import type { LiriEvent } from '@modules/session/types/events.js';
import type { ChatManager } from '@modules/chat';
import type { SessionManager } from '@modules/session/types/session.js';

const SID = 'session_stale_approval_placeholder_test';

function ev(
  seq: number,
  type: string,
  data: Record<string, unknown>
): LiriEvent {
  return { type, seq, time: seq, sessionId: SID, data } as unknown as LiriEvent;
}

afterEach(() => setSessionGatewayKernelReadProvider(null));

function makeSubject(
  events: LiriEvent[],
  persistClearedApprovalMarkers?: (
    sessionId: string,
    messageIds: readonly string[]
  ) => Promise<void>,
  sessionMetadata?: Record<string, unknown>
): SessionMessagesRead {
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
      ({
        getSession: () =>
          sessionMetadata ? { id: SID, metadata: sessionMetadata } : undefined,
      }) as unknown as SessionManager,
    getFilterDeletedRanges: () => (_sid, msgs) => msgs,
    ...(persistClearedApprovalMarkers ? { persistClearedApprovalMarkers } : {}),
  });
}

describe('SessionMessagesRead 历史等待审批占位清理', () => {
  it('无 pending 审批时清理所有 assistant 的历史占位（不只末条）', async () => {
    const listSpy = spyOn(inboxManager, 'list').mockResolvedValue({
      items: [],
      total: 0,
    } as never);
    try {
      const events: LiriEvent[] = [
        ev(1, 'user/message', { content: 'hi', messageId: 'u1' }),
        ev(2, 'assistant/tool_call', {
          toolCallId: 'call-1',
          name: 'bash',
          args: {},
          messageId: 'a1',
        }),
        ev(3, 'assistant/text', {
          content: AWAITING_APPROVAL_NOTICE,
          messageId: 'a1',
        }),
        ev(4, 'assistant/text', { content: '最终回答', messageId: 'a2' }),
      ];
      const persisted: Array<{
        sessionId: string;
        messageIds: readonly string[];
      }> = [];
      const result = await makeSubject(events, async (sessionId, ids) => {
        persisted.push({ sessionId, messageIds: [...ids] });
      }).getSessionMessages(SID);
      const a1 = result.messages.find((m) => m.id === 'a1');
      const a2 = result.messages.find((m) => m.id === 'a2');

      expect(a1).toBeDefined();
      expect(a2).toBeDefined();
      expect(String(a1?.content ?? '')).not.toContain('等待你的审批');
      expect(a2?.content).toBe('最终回答');
      expect(persisted).toEqual([{ sessionId: SID, messageIds: ['a1'] }]);
    } finally {
      listSpy.mockRestore();
    }
  });

  it('metadata 已落盘清理覆盖 ⇒ 派生结果直接干净，不再重复清理/持久化', async () => {
    const listSpy = spyOn(inboxManager, 'list').mockResolvedValue({
      items: [],
      total: 0,
    } as never);
    try {
      const events: LiriEvent[] = [
        ev(1, 'user/message', { content: 'hi', messageId: 'u1' }),
        ev(2, 'assistant/tool_call', {
          toolCallId: 'call-1',
          name: 'bash',
          args: {},
          messageId: 'a1',
        }),
        ev(3, 'assistant/text', {
          content: AWAITING_APPROVAL_NOTICE,
          messageId: 'a1',
        }),
      ];
      let persistCalls = 0;
      const result = await makeSubject(
        events,
        async () => {
          persistCalls += 1;
        },
        {
          messageOverrides: {
            a1: { clearAwaitingApprovalTurnMarker: true },
          },
        }
      ).getSessionMessages(SID);
      const a1 = result.messages.find((m) => m.id === 'a1');

      expect(String(a1?.content ?? '')).not.toContain('等待你的审批');
      expect(persistCalls).toBe(0);
    } finally {
      listSpy.mockRestore();
    }
  });
});
