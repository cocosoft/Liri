import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type http from 'http';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';
import {
  handleBatchDeleteSessions,
  handleDeleteSession,
} from '../../src/infrastructure/http/handlers/session-handlers';

describe('删除运行中会话保护（Issue #1749）', () => {
  let streaming = false;
  const deleted: string[] = [];
  const broadcasts: Array<{ event: string; data?: Record<string, unknown> }> =
    [];
  const coreAPIStub = {
    chatManager: {
      isSessionStreaming: () => streaming,
    },
    getSession: async (id: string) => ({ id, metadata: {} }),
    deleteSession: async (id: string) => {
      deleted.push(id);
    },
    getWorkspaceOpsPort: async () => ({
      getProjectStore: async () => ({
        get: () => null,
      }),
    }),
  };
  const spy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
    coreAPIStub as never
  );
  afterAll(() => spy.mockRestore());
  beforeEach(() => {
    streaming = false;
    deleted.length = 0;
    broadcasts.length = 0;
  });

  function harness(method: string, body = '') {
    let status = 0;
    let payload = '';
    const ctx = {
      readRequestBody: async () => body,
      broadcastEvent: (event: string, data?: Record<string, unknown>) => {
        broadcasts.push({ event, data });
      },
      sendError: () => {
        status = 500;
      },
    } as unknown as HandlerCtx;
    const req = {
      method,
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

  test('单删运行中会话 ⇒ 409 session_streaming，不删除/不广播', async () => {
    streaming = true;
    const h = harness('DELETE');
    await handleDeleteSession(h.ctx, h.req, h.res, 's1');
    expect(h.getStatus()).toBe(409);
    expect(h.getPayload()).toContain('会话正在运行');
    expect(deleted).toEqual([]);
    expect(broadcasts).toEqual([]);
  });

  test('批删跳过运行中会话，正常会话仍删除并按实际删除广播', async () => {
    coreAPIStub.chatManager.isSessionStreaming = (id?: string) =>
      streaming && id === 's-run';
    streaming = true;
    const h = harness('POST', JSON.stringify({ ids: ['s-run', 's-ok'] }));
    await handleBatchDeleteSessions(h.ctx, h.req, h.res);
    expect(h.getStatus()).toBe(200);
    expect(deleted).toEqual(['s-ok']);
    expect(JSON.parse(h.getPayload())).toMatchObject({
      success: true,
      deleted: 1,
      failed: 1,
    });
    expect(broadcasts.map((b) => [b.event, b.data?.id])).toEqual([
      ['session:deleted', 's-ok'],
    ]);
  });
});
