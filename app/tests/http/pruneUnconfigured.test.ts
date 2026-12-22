/**
 * P2：未装配修剪器时 POST /v1/sessions/prune 不得返回 success:true。
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import type http from 'http';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';

const spy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue({
  pruneSessions: async () => null,
} as never);
afterAll(() => spy.mockRestore());

const { handlePruneSession } =
  await import('../../src/infrastructure/http/handlers/session-handlers');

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

describe('handlePruneSession 未装配（P2）', () => {
  test('pruneSessions 返回 null ⇒ 501 而非 success:true', async () => {
    const { res, read } = makeRes();
    await handlePruneSession(
      { broadcastEvent: () => {} } as unknown as HandlerCtx,
      {} as http.IncomingMessage,
      res
    );
    const r = read();
    expect(r.status).toBe(501);
    expect(JSON.parse(r.body).error.code).toBe('not_implemented');
  });
});
