/**
 * P1-23：/steer 必须校验会话归属（当前身份 scoped store 查不到 ⇒ 404）。
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import type http from 'http';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';
import { handleSteerSession } from '../../src/infrastructure/http/handlers/steer-handlers';

const stub = {
  getChatManager: () => ({
    getSessionGateway: () => ({
      getSession: async () => null,
    }),
  }),
};
const spy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(stub as never);
afterAll(() => spy.mockRestore());

function makeReq(body: string): http.IncomingMessage {
  return {
    method: 'POST',
    url: '/',
    headers: {},
    on(event: string, cb: (arg?: unknown) => void) {
      if (event === 'data') cb(Buffer.from(body));
      if (event === 'end') queueMicrotask(() => cb());
      return this;
    },
  } as unknown as http.IncomingMessage;
}

function makeRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: string };
} {
  const out = { status: 0, body: '' };
  const res = {
    headersSent: false,
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
  } as unknown as http.ServerResponse;
  return { res, read: () => ({ status: out.status, body: out.body }) };
}

describe('steer 多租户归属校验（P1-23）', () => {
  test('会话在当前身份存储不可见 ⇒ 404，不注入 steering', async () => {
    const { res, read } = makeRes();
    await handleSteerSession(
      makeReq(JSON.stringify({ message: 'continue' })),
      res,
      {} as never,
      'other-tenant-session'
    );
    const r = read();
    expect(r.status).toBe(404);
    expect(JSON.parse(r.body).error.code).toBe('session_not_found');
  });
});
