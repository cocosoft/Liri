import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type http from 'http';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';
import {
  handleArchiveSession,
  handleUpdateSessionReadState,
} from '../../src/infrastructure/http/handlers/session-organization-handlers';
import { handleArchiveUnusedSideChat } from '../../src/infrastructure/http/handlers/session-sidechat-handler';

describe('会话 metadata 更新广播 session:meta_updated（Issue #787）', () => {
  const order: string[] = [];
  let session: unknown = { id: 's1', metadata: {} };
  let events: unknown[] = [];
  let streaming = false;
  const coreAPIStub = {
    ensureSessionsLoaded: async () => {},
    getSession: async () => session,
    chatManager: {
      isSessionStreaming: () => streaming,
    },
    updateSessionMeta: async (
      sessionId: string,
      meta: Record<string, unknown>
    ) => {
      order.push(`update:${sessionId}:${JSON.stringify(meta)}`);
    },
    getSessionObservation: async () => ({
      observation: { lastSeq: 10 },
    }),
    getSessionObservationMeta: async () => ({
      sessionId: 's1',
      generation: 1,
      lastSeq: 10,
      eventCount: 1,
      eventRevision: '1:10:1',
    }),
    getSessionEvents: async () => ({ events, tailSeq: 10 }),
  };
  const spy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
    coreAPIStub as never
  );
  afterAll(() => spy.mockRestore());
  beforeEach(() => {
    order.length = 0;
    session = { id: 's1', metadata: { lastReadSeq: 0 } };
    events = [];
    streaming = false;
  });

  function harness(body = '') {
    let status = 0;
    let payload = '';
    const ctx = {
      readRequestBody: async () => body,
      broadcastEvent: (event: string, data?: Record<string, unknown>) => {
        order.push(`broadcast:${event}:${JSON.stringify(data)}`);
      },
      sendError: () => {
        status = 500;
      },
    } as unknown as HandlerCtx;
    const req = {
      method: 'POST',
      headers: {},
      url: '/',
    } as unknown as http.IncomingMessage;
    const res = {
      headersSent: false,
      writeHead: (code: number) => {
        status = code;
        res.headersSent = true;
      },
      end: (chunk?: string) => {
        order.push('respond');
        payload = chunk ?? '';
      },
    } as unknown as http.ServerResponse & { headersSent: boolean };
    return {
      ctx,
      req,
      res,
      run: async (fn: () => Promise<void>) => fn(),
      getStatus: () => status,
      getPayload: () => payload,
    };
  }

  test('archive / unarchive 持久化后广播且响应前完成', async () => {
    for (const archive of [true, false]) {
      order.length = 0;
      const h = harness();
      await handleArchiveSession(h.ctx, h.req, h.res, 's1', archive);
      expect(h.getStatus()).toBe(200);
      expect(order[0]).toMatch(/^update:s1:/);
      expect(order[1]).toMatch(/^broadcast:session:meta_updated:/);
      expect(JSON.parse(order[1]!.slice(order[1]!.indexOf('{')))).toMatchObject(
        { id: 's1' }
      );
      expect(order[2]).toBe('respond');
    }
  });

  test('Issue #1711 运行中会话归档 ⇒ 409 session_streaming，不更新/不广播；取消归档不受限', async () => {
    streaming = true;
    order.length = 0;
    const h = harness();
    await handleArchiveSession(h.ctx, h.req, h.res, 's1', true);
    expect(h.getStatus()).toBe(409);
    expect(h.getPayload()).toContain('会话正在运行');
    expect(h.getPayload()).toContain('session_streaming');
    expect(order).toEqual(['respond']);

    const h2 = harness();
    await handleArchiveSession(h2.ctx, h2.req, h2.res, 's1', false);
    expect(h2.getStatus()).toBe(200);
    expect(order.some((x) => x.startsWith('update:'))).toBe(true);
    expect(
      order.some((x) => x.startsWith('broadcast:session:meta_updated:'))
    ).toBe(true);
  });

  test('read-state 更新后广播 session:meta_updated', async () => {
    const h = harness(JSON.stringify({ lastReadSeq: 5 }));
    await handleUpdateSessionReadState(h.ctx, h.req, h.res, 's1');
    expect(h.getStatus()).toBe(200);
    expect(order[0]).toMatch(/^update:s1:/);
    expect(order[1]).toMatch(/^broadcast:session:meta_updated:/);
    expect(order[2]).toBe('respond');
  });

  test('archive-if-unused 归档后广播 session:meta_updated', async () => {
    session = {
      id: 's-side',
      metadata: { sideChat: true, seedLength: 3 },
    };
    events = [];
    order.length = 0;
    const h = harness();
    await handleArchiveUnusedSideChat(h.ctx, h.req, h.res, 's-side');
    expect(h.getStatus()).toBe(200);
    expect(JSON.parse(h.getPayload())).toMatchObject({ archived: true });
    expect(
      order.some((o) => o.startsWith('broadcast:session:meta_updated:'))
    ).toBe(true);
  });
});
