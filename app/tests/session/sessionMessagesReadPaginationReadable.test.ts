/**
 * Issue #2810：分页窗口不得返回"纯 tool 页"（否则前端丢弃全部孤儿 tool 结果后显示暂无消息）。
 */
import { describe, expect, it } from 'bun:test';
import { SessionMessagesRead } from '@openliri/service/runtime/api/sessionMessagesRead';
import type { ChatManager } from '@modules/chat';
import type { SessionManager } from '@modules/session/types/session.js';

function makeSubject(): SessionMessagesRead {
  return new SessionMessagesRead({
    getChatManager: () => ({}) as unknown as ChatManager,
    getSessionManager: () =>
      ({ getSession: () => undefined }) as unknown as SessionManager,
    getFilterDeletedRanges: () => (_sid, msgs) => msgs,
  });
}

function msg(
  id: string,
  role: string,
  seq: number,
  extra: Record<string, unknown> = {}
) {
  return {
    id,
    role,
    content: role === 'tool' ? 'tool-result' : `${role}-content`,
    firstEventSeq: seq,
    lastEventSeq: seq,
    timestamp: 1000 + seq,
    ...extra,
  };
}

describe('SessionMessagesRead 可读分页（#2810）', () => {
  it('尾部 60 条全 tool 时回退到最近非 tool 锚点，页内含 assistant/user', () => {
    const list = [
      msg('u1', 'user', 1),
      msg('a1', 'assistant', 2, {
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'bash' } },
        ],
      }),
      ...Array.from({ length: 100 }, (_, i) =>
        msg(`t${i + 1}`, 'tool', 3 + i, { toolCallId: `call_${i + 1}` })
      ),
    ];
    const subject = makeSubject() as unknown as {
      _paginateMessages: (
        sessionId: string,
        messages: typeof list,
        query: { limit?: number; maxVisible?: number }
      ) => { messages: typeof list; hasMore: boolean };
    };
    const page = subject._paginateMessages('s-test', list, {
      limit: 30,
      maxVisible: 10,
    });
    expect(page.messages.length).toBeGreaterThan(0);
    expect(page.messages.some((m) => m.role !== 'tool')).toBe(true);
    expect(page.hasMore).toBe(true);
  });

  it('普通 limit 分页同样不返回纯 tool 页（单轮 58 tool 回归 #2650）', () => {
    const list = [
      msg('u1', 'user', 1),
      msg('a1', 'assistant', 2),
      ...Array.from({ length: 58 }, (_, i) => msg(`t${i + 1}`, 'tool', 3 + i)),
    ];
    const subject = makeSubject() as unknown as {
      _paginateMessages: (
        sessionId: string,
        messages: typeof list,
        query: { limit?: number }
      ) => { messages: typeof list; hasMore: boolean };
    };
    const page = subject._paginateMessages('s-test', list, { limit: 30 });
    expect(page.messages.some((m) => m.role !== 'tool')).toBe(true);
  });
});
