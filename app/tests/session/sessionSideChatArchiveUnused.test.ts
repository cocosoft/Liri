import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type http from 'http';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';
import { isSideChatUnused } from '@modules/session/gateway/sideChatPolicy';
import { handleArchiveUnusedSideChat } from '../../src/infrastructure/http/handlers/session-sidechat-handler';
import type { LiriEvent } from '@modules/session/types/events';

function ev(
  seq: number,
  type: LiriEvent['type'],
  data: Record<string, unknown> = {}
): LiriEvent {
  return {
    type,
    seq,
    time: 1700000000000 + seq,
    sessionId: 's-side',
    schemaVersion: 1,
    data,
  } as LiriEvent;
}

describe('sidechat 未使用判定（Issue #388）', () => {
  test('分支后仅有清理事件/无事件 ⇒ unused；清理事件不算使用', () => {
    const seed = [
      ev(1, 'turn/start', { turn: 1 }),
      ev(2, 'user/message', { content: 'parent', messageId: 'u1' }),
      ev(3, 'turn/end', { turn: 1, finishReason: 'stop' }),
    ];
    const cleanup = [
      ev(4, 'context/steering', { inputId: 'q1', status: 'canceled' }),
      ev(5, 'assistant/todo', { action: 'write', taskCard: { tasks: [] } }),
    ];
    expect(isSideChatUnused([...seed, ...cleanup], 3)).toBe(true);
    expect(isSideChatUnused(seed, 3)).toBe(true);
  });

  test('分支后出现 user/message、turn/start、compaction 或助手输出 ⇒ used', () => {
    const seed = [ev(1, 'turn/start', { turn: 1 })];
    for (const used of [
      ev(2, 'user/message', { content: 'side question', messageId: 'u2' }),
      ev(2, 'turn/start', { turn: 2 }),
      ev(2, 'context/compaction', { phase: 'done' }),
      ev(2, 'assistant/text', { content: 'answer', messageId: 'a2' }),
    ]) {
      expect(isSideChatUnused([...seed, used], 1)).toBe(false);
    }
  });

  test('分支后队列中的用户 steering 属于使用；取消清理与 workspace 通知不算使用', () => {
    const seed = [ev(1, 'turn/start', { turn: 1 })];
    const queued = ev(2, 'context/steering', {
      message: 'queued question',
      text: 'queued question',
      source: 'user',
      inputId: 'in_q1',
      status: 'queued',
      createdAt: 1700000000002,
    });
    expect(isSideChatUnused([...seed, queued], 1)).toBe(false);

    const canceledCleanup = ev(3, 'context/steering', {
      message: 'inherited',
      source: 'user',
      inputId: 'in_old',
      status: 'canceled',
      createdAt: 1700000000003,
    });
    const workspaceNotice = ev(4, 'context/steering', {
      message: '[工作目录] notice',
      source: 'workspace',
      inputId: 'workspace_notice_1',
      status: 'queued',
      createdAt: 1700000000004,
    });
    expect(
      isSideChatUnused([...seed, canceledCleanup, workspaceNotice], 1)
    ).toBe(true);
  });
});

describe('POST archive-if-unused handler（Issue #388）', () => {
  const calls: Array<{ sessionId: string; meta: Record<string, unknown> }> = [];
  let source: unknown = {
    id: 's-side',
    metadata: { sideChat: true, seedLength: 3 },
  };
  let events: LiriEvent[] = [];
  let eventQuery: Record<string, unknown> | undefined;
  const coreAPIStub = {
    ensureSessionsLoaded: async () => {},
    getSession: async () => source,
    getSessionEvents: async (
      _sessionId: string,
      query?: Record<string, unknown>
    ) => {
      eventQuery = query;
      return { events, tailSeq: 10 };
    },
    updateSessionMeta: async (
      sessionId: string,
      meta: Record<string, unknown>
    ) => {
      calls.push({ sessionId, meta });
    },
  };
  const spy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
    coreAPIStub as never
  );
  afterAll(() => spy.mockRestore());
  beforeEach(() => {
    calls.length = 0;
    eventQuery = undefined;
    source = { id: 's-side', metadata: { sideChat: true, seedLength: 3 } };
    events = [ev(1, 'turn/start', { turn: 1 })];
  });

  function harness() {
    let status = 0;
    let payload = '';
    const ctx = {
      readRequestBody: async () => '',
      broadcastEvent: () => {},
      sendError: () => {
        status = 500;
      },
    } as unknown as HandlerCtx;
    const req = { method: 'POST', headers: {} } as http.IncomingMessage;
    const res = {
      writeHead: (code: number) => {
        status = code;
      },
      end: (chunk?: string) => {
        payload = chunk ?? '';
      },
    } as unknown as http.ServerResponse;
    return {
      run: () => handleArchiveUnusedSideChat(ctx, req, res, 's-side'),
      getStatus: () => status,
      getPayload: () => payload,
    };
  }

  test('未使用 sidechat ⇒ 写入 archivedAt 并返回 archived:true', async () => {
    const h = harness();
    await h.run();
    expect(h.getStatus()).toBe(200);
    expect(JSON.parse(h.getPayload())).toMatchObject({
      archived: true,
      reason: 'unused',
    });
    expect(calls).toHaveLength(1);
    expect(typeof calls[0]?.meta['archivedAt']).toBe('string');
  });

  test('已使用 sidechat ⇒ 不更新 metadata，返回 archived:false/used', async () => {
    events = [
      ev(1, 'turn/start', { turn: 1 }),
      ev(4, 'user/message', { content: 'side', messageId: 'u2' }),
    ];
    const h = harness();
    await h.run();
    expect(h.getStatus()).toBe(200);
    expect(JSON.parse(h.getPayload())).toMatchObject({
      archived: false,
      reason: 'used',
    });
    expect(calls).toHaveLength(0);
  });

  test('非 sidechat ⇒ 400 且不更新 metadata', async () => {
    source = { id: 's-normal', metadata: {} };
    const h = harness();
    await h.run();
    expect(h.getStatus()).toBe(400);
    expect(calls).toHaveLength(0);
  });

  test('长种子：按 fromSeq=seedLength+1 读取分支后事件，避免使用事件落在窗口外误归档', async () => {
    source = {
      id: 's-side',
      metadata: { sideChat: true, seedLength: 10050 },
    };
    // 模拟事件窗口：仅当传入 fromSeq 才返回分支后的使用事件
    const originalGetSessionEvents = coreAPIStub.getSessionEvents;
    let seenQuery: Record<string, unknown> | undefined;
    coreAPIStub.getSessionEvents = async (sessionId, query) => {
      seenQuery = query;
      if (query?.['fromSeq'] === 10051) {
        return {
          events: [
            ev(10051, 'user/message', {
              content: 'side used',
              messageId: 'u-side',
            }),
          ],
          tailSeq: 10051,
        };
      }
      return { events: [], tailSeq: 10051 };
    };
    try {
      const h = harness();
      await h.run();
      expect(h.getStatus()).toBe(200);
      expect(seenQuery).toMatchObject({ fromSeq: 10051 });
      expect(JSON.parse(h.getPayload())).toMatchObject({
        archived: false,
        reason: 'used',
      });
      expect(calls).toHaveLength(0);
    } finally {
      coreAPIStub.getSessionEvents = originalGetSessionEvents;
    }
  });
});
