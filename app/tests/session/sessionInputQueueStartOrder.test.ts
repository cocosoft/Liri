import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type http from 'http';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';
import { handleStartSessionInput } from '../../src/infrastructure/http/handlers/session-input-queue-handler';

describe('提前开始空闲会话输入写入顺序（Issue #1719）', () => {
  const order: string[] = [];
  const appended: Array<Record<string, unknown>> = [];
  let deliverOk = true;
  let deliverDelivery: 'started' | 'queued' = 'started';
  const queuedEvent = {
    type: 'context/steering',
    schemaVersion: 1,
    seq: 1,
    time: 1,
    sessionId: 's1',
    data: {
      message: 'hello queue',
      text: 'hello queue',
      source: 'user',
      inputId: 'i1',
      status: 'queued',
      createdAt: 1,
    },
  };
  const coreAPIStub = {
    ensureSessionsLoaded: async () => {},
    getSession: async () => ({ id: 's1', metadata: {} }),
    getSessionEvents: async () => ({ events: [queuedEvent], hasMore: false }),
    getChatManager: () => ({
      isSessionStreaming: () => false,
      appendStreamEvent: async (
        _sid: string,
        event: Record<string, unknown>
      ) => {
        order.push('append');
        appended.push(event);
        return { ok: true };
      },
      ensureDurabilityBarrier: async () => {},
    }),
    deliverSessionMessage: async () => {
      order.push('deliver');
      return deliverOk
        ? { ok: true, delivery: deliverDelivery, inputId: 'i1' }
        : { ok: false, delivery: 'started', reason: 'delivery_failed' };
    },
  };
  const spy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
    coreAPIStub as never
  );
  afterAll(() => spy.mockRestore());
  beforeEach(() => {
    deliverOk = true;
    deliverDelivery = 'started';
    order.length = 0;
    appended.length = 0;
  });

  test('Issue #1761 deliver 失败时重新入队 retry，避免输入丢失', async () => {
    deliverOk = false;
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
        payload = chunk ?? '';
      },
    } as unknown as http.ServerResponse & { headersSent: boolean };

    await handleStartSessionInput(ctx, req, res, 's1', 'i1');

    expect(status).toBe(500);
    expect(order).toEqual(['append', 'deliver', 'append']);
    expect(
      appended.map((e) => (e.data as Record<string, unknown>).status)
    ).toEqual(['admitted', 'queued']);
    const retry = appended[1]?.data as Record<string, unknown>;
    expect(retry.inputId).not.toBe('i1');
    expect(retry.message).toBe('hello queue');
    expect(retry.source).toBe('user');
    expect(JSON.parse(payload)).toMatchObject({
      error: { code: 'start_failed' },
    });
  });

  test('先写 admitted 事件再 deliver 启动，避免轮次先读取 queued 重复消费', async () => {
    order.length = 0;
    appended.length = 0;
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
        payload = chunk ?? '';
      },
    } as unknown as http.ServerResponse & { headersSent: boolean };

    await handleStartSessionInput(ctx, req, res, 's1', 'i1');

    expect(status).toBe(200);
    expect(order).toEqual(['append', 'deliver']);
    expect(appended[0]?.data).toMatchObject({
      inputId: 'i1',
      status: 'admitted',
      operation: 'start',
    });
    expect(JSON.parse(payload)).toMatchObject({
      ok: true,
      inputId: 'i1',
      started: true,
      promoted: true,
    });
  });

  test('#2872 判空闲后 deliver 竞态转 queued ⇒ 新 inputId 入队、如实返回 started:false', async () => {
    deliverDelivery = 'queued';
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
        payload = chunk ?? '';
      },
    } as unknown as http.ServerResponse & { headersSent: boolean };

    await handleStartSessionInput(ctx, req, res, 's1', 'i1');

    expect(status).toBe(200);
    expect(order).toEqual(['append', 'deliver', 'append']);
    expect(
      appended.map((e) => (e.data as Record<string, unknown>).status)
    ).toEqual(['admitted', 'queued']);
    const queued = appended[1]?.data as Record<string, unknown>;
    expect(queued.inputId).not.toBe('i1');
    expect(String(queued.inputId)).toContain('_queued_');
    expect(queued.message).toBe('hello queue');
    expect(JSON.parse(payload)).toMatchObject({
      ok: true,
      inputId: queued.inputId,
      requestedInputId: 'i1',
      started: false,
      queued: true,
      promoted: true,
    });
  });
});
