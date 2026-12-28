import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type http from 'http';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';
import { handleGetSessionLineage } from '../../src/infrastructure/http/handlers/session-organization-handlers';

describe('GET lineage sidechat 活动投影（Issue #1586）', () => {
  let eventsBySession: Record<string, unknown[]> = {};
  const coreAPIStub = {
    ensureSessionsLoaded: async () => {},
    getSession: async (id: string) =>
      id === 'p1' ? { id, metadata: {} } : null,
    listSessions: async () => [
      {
        id: 'p1',
        title: '主会话',
        status: 'active',
        updatedAt: 1,
        metadata: {},
      },
      {
        id: 'side-used',
        title: '已用侧会话',
        status: 'running',
        updatedAt: '2026-12-28T01:00:00.000Z',
        metadata: { parentSessionId: 'p1', sideChat: true, seedLength: 2 },
      },
      {
        id: 'side-unused',
        title: '未用侧会话',
        status: 'idle',
        updatedAt: '2026-12-28T00:30:00.000Z',
        metadata: { parentSessionId: 'p1', sideChat: true, seedLength: 2 },
      },
      {
        id: 'side-archived',
        title: '已归档侧会话',
        status: 'completed',
        metadata: {
          parentSessionId: 'p1',
          sideChat: true,
          seedLength: 2,
          archivedAt: '2026-12-28T01:30:00.000Z',
        },
      },
      {
        id: 'fork-1',
        title: '普通分支',
        status: 'completed',
        metadata: { parentSessionId: 'p1' },
      },
    ],
    getSessionEvents: async (id: string) => ({
      events: eventsBySession[id] ?? [],
      tailSeq: 10,
    }),
  };
  const spy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
    coreAPIStub as never
  );
  afterAll(() => spy.mockRestore());
  beforeEach(() => {
    eventsBySession = {
      'side-used': [
        {
          type: 'user/message',
          seq: 3,
          time: 1,
          sessionId: 'side-used',
          data: { content: 'hi', messageId: 'u1' },
        },
      ],
      'side-unused': [
        {
          type: 'context/steering',
          seq: 3,
          time: 1,
          sessionId: 'side-unused',
          data: {
            inputId: 'old',
            source: 'user',
            status: 'canceled',
            message: 'old',
          },
        },
      ],
    };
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
    const req = {
      method: 'GET',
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
        payload = chunk ?? '';
      },
    } as unknown as http.ServerResponse & { headersSent: boolean };
    return {
      ctx,
      req,
      res,
      getStatus: () => status,
      getPayload: () => payload,
    };
  }

  test('sidechat 子节点带 used/status/updatedAt/archivedAt，普通分支不标 sideChat', async () => {
    const h = harness();
    await handleGetSessionLineage(h.ctx, h.req, h.res, 'p1');
    expect(h.getStatus()).toBe(200);
    const body = JSON.parse(h.getPayload()) as {
      children: Array<Record<string, unknown>>;
    };
    const byId = new Map(body.children.map((c) => [c['id'], c]));
    expect(byId.get('side-used')).toMatchObject({
      sideChat: true,
      used: true,
      status: 'running',
      updatedAt: '2026-12-28T01:00:00.000Z',
    });
    expect(byId.get('side-unused')).toMatchObject({
      sideChat: true,
      used: false,
      status: 'idle',
    });
    expect(byId.get('side-archived')).toMatchObject({
      sideChat: true,
      archivedAt: '2026-12-28T01:30:00.000Z',
    });
    expect(byId.get('fork-1')).not.toHaveProperty('sideChat');
  });
});
