/**
 * UI 消息派生与事件流读取走内核读取钩子：
 * - 内核承载会话（即使旧 events 存在）优先从内核事件派生；
 * - 事件日志内删除/编辑投影快照在派生路径生效；
 * - getSessionEvents 支持 recent/limit 窗口读内核事件。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { LiriEvent } from '@modules/session/types/events';
import {
  SessionMessageSnapshotStore,
  setSessionGatewayKernelReadProvider,
} from '@modules/session';
import { SessionMessagesRead } from '@openliri/service/runtime/api/sessionMessagesRead';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-ui-read-'));
  roots.push(dir);
  return dir;
}

function ev(
  seq: number,
  type: LiriEvent['type'],
  data: Record<string, unknown>
): LiriEvent {
  return {
    type,
    seq,
    time: 1700000000000 + seq,
    sessionId: 's-ui',
    schemaVersion: 1,
    data,
  } as LiriEvent;
}

const kernelEvents: LiriEvent[] = [
  ev(1, 'turn/start', { turn: 1 }),
  ev(2, 'user/message', { content: 'hello', messageId: 'u1' }),
  ev(3, 'assistant/text', { content: 'old answer', messageId: 'a1' }),
  ev(4, 'turn/end', { turn: 1, finishReason: 'stop' }),
  ev(5, 'session/message_projection', {
    deletedMessageRanges: [{ startSeq: 3, endSeq: 3 }],
    messageOverrides: { u1: { content: 'hello edited' } },
  }),
];

function makeReader(
  metadata: Record<string, unknown> = {},
  snapshotStore?: SessionMessageSnapshotStore
): SessionMessagesRead {
  return new SessionMessagesRead({
    ...(snapshotStore
      ? { getMessageSnapshotStore: () => snapshotStore }
      : {}),
    getChatManager: () =>
      ({
        _getOrCreateEventLog: () => ({
          exists: () => false,
          read: async () => [],
          getTailSeq: async () => 0,
        }),
        getSessionGateway: () => ({
          getMessages: async () => [],
        }),
      }) as never,
    getSessionManager: () =>
      ({
        getSession: () => ({ metadata }),
      }) as never,
    getFilterDeletedRanges: () => (sessionId, messages) => {
      const ranges = metadata.deletedMessageRanges as
        Array<{ startSeq: number; endSeq: number | null }> | undefined;
      if (!ranges?.length) return messages;
      const list = messages as unknown as Array<{ lastEventSeq?: number }>;
      return list.filter((m) => {
        const seq = m.lastEventSeq;
        if (typeof seq !== 'number') return true;
        return !ranges.some(
          (r) => seq >= r.startSeq && (r.endSeq === null || seq <= r.endSeq)
        );
      }) as unknown as typeof messages;
    },
  });
}

afterEach(() => {
  setSessionGatewayKernelReadProvider(null);
  while (roots.length > 0) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  }
});

describe('UI 读取接入内核事件（W4）', () => {
  test('内核会话派生消息优先内核事件并应用事件投影快照', async () => {
    setSessionGatewayKernelReadProvider(() => ({
      readSessionEvents: async (sessionId) =>
        sessionId === 's-ui' ? kernelEvents : null,
    }));
    const messages =
      await makeReader()._deriveSessionMessagesFromEvents('s-ui');
    expect(messages?.map((m) => m.id)).toEqual(['u1']);
    expect(messages?.[0]?.content).toBe('hello edited');
  });

  test('冷会话派生路径应用旧 metadata 投影覆盖（删除/编辑兼容桥）', async () => {
    setSessionGatewayKernelReadProvider(() => ({
      readSessionEvents: async (sessionId) =>
        sessionId === 's-ui' ? kernelEvents.slice(0, 4) : null,
      readProjectionOverlay: async () => ({
        deletedMessageRanges: [{ startSeq: 3, endSeq: 3 }],
        messageOverrides: { u1: { content: 'hello from metadata' } },
      }),
    }));
    const messages =
      await makeReader()._deriveSessionMessagesFromEvents('s-ui');
    expect(messages?.map((m) => m.id)).toEqual(['u1']);
    expect(messages?.[0]?.content).toBe('hello from metadata');
  });

  test('getSessionMessages 中事件投影快照覆盖 stale metadata 覆盖', async () => {
    setSessionGatewayKernelReadProvider(() => ({
      readSessionEvents: async (sessionId) =>
        sessionId === 's-ui' ? kernelEvents : null,
    }));
    const reader = makeReader({
      messageOverrides: { u1: { content: 'stale metadata' } },
    });
    const out = await reader.getSessionMessages('s-ui');
    expect(out.messages.map((m) => m.id)).toEqual(['u1']);
    expect(out.messages[0]?.content).toBe('hello edited');
  });

  test('getSessionEvents 内核分支附带当前 turn liveTurnSnapshot', async () => {
    const openTurnEvents = [
      ev(1, 'turn/start', { turn: 1 }),
      ev(2, 'user/message', { content: 'hi', messageId: 'u1' }),
      ev(3, 'assistant/text', { content: 'partial', messageId: 'a1' }),
    ];
    setSessionGatewayKernelReadProvider(() => ({
      readSessionEvents: async (sessionId) =>
        sessionId === 's-ui' ? openTurnEvents : null,
      readSessionGeneration: async (sessionId) =>
        sessionId === 's-ui' ? 2 : null,
    }));
    const open = await makeReader().getSessionEvents('s-ui', {
      recent: true,
      limit: 10,
    });
    expect(open.eventRevision).toBe('2:3:3');
    expect(open.source).toBe('kernel');
    expect(open.liveTurnSnapshot?.turnId).toBe(1);
    expect(
      open.liveTurnSnapshot?.items.some(
        (i) => i.id === 'a1' && i.content === 'partial'
      )
    ).toBe(true);

    setSessionGatewayKernelReadProvider(() => ({
      readSessionEvents: async (sessionId) =>
        sessionId === 's-ui'
          ? [
              ...openTurnEvents,
              ev(4, 'turn/end', { turn: 1, finishReason: 'stop' }),
            ]
          : null,
    }));
    const closed = await makeReader().getSessionEvents('s-ui', {
      recent: true,
      limit: 10,
    });
    expect(closed.liveTurnSnapshot).toBeNull();
    expect(closed.eventRevision).toBe('1:4:4');
  });

  test('metadata 编辑变化使内存派生缓存与持久化快照同时失效', async () => {
    const root = newRoot();
    const metadata: Record<string, unknown> = {
      messageOverrides: { u1: { content: 'first' } },
    };
    const store = new SessionMessageSnapshotStore(join(root, 'kernel'));
    setSessionGatewayKernelReadProvider(() => ({
      readSessionEvents: async (sessionId) =>
        sessionId === 's-ui' ? kernelEvents.slice(0, 4) : null,
      readSessionGeneration: async () => 1,
      readSessionSizeBytes: async () => 100,
    }));
    const reader = makeReader(metadata, store);
    const first = await reader._deriveSessionMessagesFromEvents('s-ui');
    expect(first?.[0]?.content).toBe('first');

    metadata.messageOverrides = { u1: { content: 'second' } };
    const second = await reader._deriveSessionMessagesFromEvents('s-ui');
    expect(second?.[0]?.content).toBe('second');
  });

  test('快照文件为 null 或内核 stat 失败时回退事件派生而不抛错', async () => {
    const root = newRoot();
    const store = new SessionMessageSnapshotStore(join(root, 'kernel'));
    mkdirSync(join(root, 'kernel', 's_s-ui'), { recursive: true });
    writeFileSync(
      join(root, 'kernel', 's_s-ui', '.messages.v1.json'),
      'null',
      'utf-8'
    );
    setSessionGatewayKernelReadProvider(() => ({
      readSessionEvents: async (sessionId) =>
        sessionId === 's-ui' ? kernelEvents.slice(0, 4) : null,
      readSessionGeneration: async () => {
        throw new Error('stat failed');
      },
      readSessionSizeBytes: async () => {
        throw new Error('stat failed');
      },
    }));
    const reader = makeReader({}, store);
    const messages = await reader._deriveSessionMessagesFromEvents('s-ui');
    expect(messages?.map((m) => m.id)).toEqual(['u1', 'a1']);
  });

  test('getSessionEvents 内核分支支持 recent 尾部窗口读取', async () => {
    setSessionGatewayKernelReadProvider(() => ({
      readSessionEvents: async (sessionId) =>
        sessionId === 's-ui' ? kernelEvents : null,
    }));
    const result = await makeReader().getSessionEvents('s-ui', {
      recent: true,
      limit: 1,
    });
    expect(result.events.map((e) => e.seq)).toEqual([5]);
    expect(result.tailSeq).toBe(5);
    expect(result.hasEarlier).toBe(true);
    expect(result.hasMore).toBe(false);
  });
});
