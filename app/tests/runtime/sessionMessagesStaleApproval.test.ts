/**
 * 真机 session_my00p24cd8447b8152：审批批准后，上一段助手消息上仍留着
 * 「⏸ 有工具调用正在等待你的审批…」占位文本；前端只清最后一条 assistant 的
 * `awaiting_approval` 标记，导致这条历史占位永久留在气泡里。
 *
 * 会话已无 pending 审批时，读路径应清理所有 assistant 消息上的陈旧占位与收尾标记。
 */
import { describe, expect, it, spyOn } from 'bun:test';
import { AWAITING_APPROVAL_NOTICE } from '@shared/types';
import { inboxManager } from '@openliri/service/runtime/InboxManager';
import { SessionMessagesRead } from '@openliri/service/runtime/api/sessionMessagesRead';
import type { EventLogStorage } from '@modules/session';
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

function makeSubject(events: LiriEvent[]): SessionMessagesRead {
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
      const result = await makeSubject(events).getSessionMessages(SID);
      const a1 = result.messages.find((m) => m.id === 'a1');
      const a2 = result.messages.find((m) => m.id === 'a2');

      expect(a1).toBeDefined();
      expect(a2).toBeDefined();
      expect(String(a1?.content ?? '')).not.toContain('等待你的审批');
      expect(a2?.content).toBe('最终回答');
    } finally {
      listSpy.mockRestore();
    }
  });
});
