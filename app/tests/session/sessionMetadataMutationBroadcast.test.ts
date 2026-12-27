import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type http from 'http';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';
import {
  handleDeleteSessionAttachment,
  handleUpsertSessionAttachment,
} from '../../src/infrastructure/http/handlers/session-attachments-handler';
import { handleSetRecoveryDecision } from '../../src/infrastructure/http/handlers/session-recovery-handler';

describe('附件/恢复决策 metadata 更新广播（Issue #825）', () => {
  const order: string[] = [];
  let session: unknown = { id: 's1', metadata: {} };
  const coreAPIStub = {
    ensureSessionsLoaded: async () => {},
    getSession: async () => session,
    updateSessionMeta: async (
      sessionId: string,
      meta: Record<string, unknown>
    ) => {
      order.push(`update:${sessionId}:${JSON.stringify(meta)}`);
    },
  };
  const spy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
    coreAPIStub as never
  );
  afterAll(() => spy.mockRestore());
  beforeEach(() => {
    order.length = 0;
    session = { id: 's1', metadata: {} };
  });

  function harness(body: string) {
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
      getStatus: () => status,
      getPayload: () => payload,
    };
  }

  test('upsert attachment 持久化后广播再响应', async () => {
    const h = harness(
      JSON.stringify({
        type: 'file',
        identityKey: 'k1',
        payload: { path: 'a.txt' },
      })
    );
    await handleUpsertSessionAttachment(h.ctx, h.req, h.res, 's1');
    expect(h.getStatus()).toBe(200);
    expect(order[0]).toMatch(/^update:s1:/);
    expect(order[1]).toMatch(/^broadcast:session:meta_updated:/);
    expect(order[2]).toBe('respond');
  });

  test('delete attachment 持久化后广播再响应', async () => {
    session = {
      id: 's1',
      metadata: {
        attachments: [
          {
            type: 'file',
            identityKey: 'k1',
            payload: { path: 'a.txt' },
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      },
    };
    const h = harness('');
    await handleDeleteSessionAttachment(
      h.ctx,
      h.req,
      h.res,
      's1',
      'file',
      'k1'
    );
    expect(h.getStatus()).toBe(200);
    expect(JSON.parse(h.getPayload())).toMatchObject({ removed: true });
    expect(order[0]).toMatch(/^update:s1:/);
    expect(order[1]).toMatch(/^broadcast:session:meta_updated:/);
    expect(order[2]).toBe('respond');
  });

  test('recovery decision 持久化后广播再响应', async () => {
    const h = harness(JSON.stringify({ mode: 'off' }));
    await handleSetRecoveryDecision(h.ctx, h.req, h.res, 's1');
    expect(h.getStatus()).toBe(200);
    expect(order[0]).toMatch(/^update:s1:/);
    expect(order[1]).toMatch(/^broadcast:session:meta_updated:/);
    expect(order[2]).toBe('respond');
  });
});
