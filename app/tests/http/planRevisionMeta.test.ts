/**
 * #1618：`PATCH /v1/sessions/:id/meta { plan_revision_feedback }` HTTP 边界回归。
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type http from 'http';

import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';

let updateCalls: Array<Record<string, unknown>> = [];

const coreAPIStub = {
  updateSessionMeta: async (
    _sessionId: string,
    patch: Record<string, unknown>
  ) => {
    updateCalls.push(patch);
    return { updatedAt: new Date() };
  },
};

const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
  coreAPIStub as never
);

afterAll(() => {
  getCoreAPISpy.mockRestore();
});

beforeEach(() => {
  updateCalls = [];
});

const { handleUpdateSessionMeta } =
  await import('../../src/infrastructure/http/handlers/session-handlers');

function makeReq(): http.IncomingMessage {
  return {
    url: '/v1/sessions/s-1/meta',
    method: 'PATCH',
  } as unknown as http.IncomingMessage;
}

function makeRes(): {
  res: http.ServerResponse;
  status: () => number;
  body: () => string;
} {
  const out = { status: 0, body: '' };
  const res = {
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
    on: () => undefined,
    write: () => true,
    socket: null,
  } as unknown as http.ServerResponse;
  return { res, status: () => out.status, body: () => out.body };
}

function makeCtx(body: Record<string, unknown>): HandlerCtx {
  return {
    sendError: () => undefined,
    readRequestBody: async () => JSON.stringify(body),
    checkFilePathPermission: async () => ({ allowed: true }),
    broadcastEvent: () => undefined,
  };
}

describe('PATCH /v1/sessions/:id/meta plan_revision_feedback', () => {
  test('合法反馈 ⇒ trim 后写入 updateSessionMeta.planRevisionFeedback', async () => {
    const out = makeRes();
    await handleUpdateSessionMeta(
      makeCtx({ plan_revision_feedback: '  请补充回滚步骤  ' }),
      makeReq(),
      out.res,
      's-1'
    );
    expect(out.status()).toBe(200);
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]!.planRevisionFeedback).toBe('请补充回滚步骤');
  });

  test('非法类型/空串/超长 ⇒ 400 且不落库', async () => {
    for (const value of [123, '   ', 'x'.repeat(4001)]) {
      const out = makeRes();
      await handleUpdateSessionMeta(
        makeCtx({ plan_revision_feedback: value }),
        makeReq(),
        out.res,
        's-1'
      );
      expect(out.status()).toBe(400);
      expect(updateCalls).toHaveLength(0);
    }
  });

  test('合法 plan_rejection_reason ⇒ trim 后写入 updateSessionMeta.planRejectionReason', async () => {
    const out = makeRes();
    await handleUpdateSessionMeta(
      makeCtx({ plan_rejection_reason: '  方案不可行  ' }),
      makeReq(),
      out.res,
      's-1'
    );
    expect(out.status()).toBe(200);
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]!.planRejectionReason).toBe('方案不可行');
  });

  test('非法 plan_rejection_reason ⇒ 400；与 work_mode=do 同传 ⇒ 400', async () => {
    for (const body of [
      { plan_rejection_reason: 123 },
      { plan_rejection_reason: 'x'.repeat(4001) },
      { plan_rejection_reason: '拒绝', work_mode: 'do' },
    ]) {
      const out = makeRes();
      await handleUpdateSessionMeta(makeCtx(body), makeReq(), out.res, 's-1');
      expect(out.status()).toBe(400);
      expect(updateCalls).toHaveLength(0);
    }
  });

  test('与 work_mode=do 同传 ⇒ 400 且不落库', async () => {
    const out = makeRes();
    await handleUpdateSessionMeta(
      makeCtx({
        plan_revision_feedback: '请修改',
        work_mode: 'do',
      }),
      makeReq(),
      out.res,
      's-1'
    );
    expect(out.status()).toBe(400);
    expect(updateCalls).toHaveLength(0);
  });
});
