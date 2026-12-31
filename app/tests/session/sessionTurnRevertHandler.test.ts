import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type http from 'http';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';
import { handleRevertSessionTurn } from '../../src/infrastructure/http/handlers/session-turn-revert-handler';
import type { LiriEvent } from '@modules/session/types/events';

function ev(
  seq: number,
  type: LiriEvent['type'],
  data: Record<string, unknown>
): LiriEvent {
  return {
    type,
    seq,
    time: seq,
    sessionId: 's1',
    schemaVersion: 1,
    data,
  } as LiriEvent;
}

describe('revert-turn 流式并发保护（Issue #1116）', () => {
  let streaming = true;
  let getSessionEventsCalls = 0;
  const appended: Array<Record<string, unknown>> = [];
  const coreAPIStub = {
    ensureSessionsLoaded: async () => {},
    getSession: async () => ({ id: 's1' }),
    getChatManager: () => ({
      isSessionStreaming: () => streaming,
      appendStreamEvent: async (
        _sid: string,
        event: Record<string, unknown>
      ) => {
        appended.push(event);
        return { ok: true, tailSeq: 20 };
      },
      ensureDurabilityBarrier: async () => {},
    }),
    getSessionEvents: async () => {
      getSessionEventsCalls += 1;
      return {
        events: [
          ev(1, 'turn/start', { turn: 1 }),
          ev(2, 'user/message', { content: 'q1', messageId: 'u1' }),
          ev(3, 'turn/end', { turn: 1, finishReason: 'stop' }),
          ev(4, 'turn/start', { turn: 2 }),
          ev(5, 'user/message', { content: 'q2', messageId: 'u2' }),
        ],
        tailSeq: 5,
      };
    },
    getSessionObservation: async () => ({
      observation: { eventRevision: 'rev-1' },
    }),
    getSessionObservationMeta: async () => ({
      sessionId: 's1',
      generation: 1,
      lastSeq: 5,
      eventCount: 5,
      eventRevision: 'rev-1',
    }),
  };
  const spy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
    coreAPIStub as never
  );
  afterAll(() => spy.mockRestore());
  beforeEach(() => {
    streaming = true;
    getSessionEventsCalls = 0;
    appended.length = 0;
  });

  function harness() {
    let status = 0;
    let payload = '';
    const ctx = {
      readRequestBody: async () => JSON.stringify({ beforeTurnIndex: 2 }),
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
    return {
      ctx,
      req,
      res,
      getStatus: () => status,
      getPayload: () => payload,
    };
  }

  test('流式中 ⇒ 409 SESSION_STREAMING，不读事件不写回退事件', async () => {
    const h = harness();
    await handleRevertSessionTurn(h.ctx, h.req, h.res, 's1');
    expect(h.getStatus()).toBe(409);
    expect(JSON.parse(h.getPayload())).toMatchObject({
      error: { code: 'SESSION_STREAMING' },
    });
    expect(getSessionEventsCalls).toBe(0);
    expect(appended).toHaveLength(0);
  });

  test('非流式 ⇒ 正常写入回退事件并返回 200', async () => {
    streaming = false;
    const h = harness();
    await handleRevertSessionTurn(h.ctx, h.req, h.res, 's1');
    expect(h.getStatus()).toBe(200);
    expect(getSessionEventsCalls).toBe(1);
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({
      type: 'context/compaction',
      data: expect.objectContaining({
        compactedRange: { startSeq: 4, endSeq: 5 },
      }),
    });
    expect(JSON.parse(h.getPayload())).toMatchObject({
      ok: true,
      boundary: 3,
    });
  });
});
