/**
 * 凭据管理面门禁的**调度级**回归（issue #2418 / #2421 / #2426）
 *
 * 单测 `AdminWriteRoutes.test.ts` 只锁判定纯函数；这里锁 `dispatchRoute` 的真实行为：
 * 携带普通 user token 的请求在进入 handler **之前**就被 403 拦下，
 * 因而响应体里不可能出现渠道 config / MCP env/headers / TTS apiKey。
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import http from 'node:http';
import net from 'node:net';
import { authTokens } from '../handlers/auth-handlers';
import { dispatchRoute } from '../handlers/route-table';
import type { HandlerCtx } from '../handlers/handler-utils';

function makeReq(authHeader: string): http.IncomingMessage {
  const req = new http.IncomingMessage(new net.Socket());
  req.method = 'GET';
  req.headers = { authorization: authHeader };
  return req;
}

function makeRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: string };
} {
  const out = { status: 0, body: '' };
  const res = {
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
  } as unknown as http.ServerResponse;
  return { res, read: () => out };
}

/** 门禁先于路由分发返回 ⇒ 不会触达 handler，ctx 只需占位 */
const noCtx = null as unknown as HandlerCtx;

async function call(
  pathname: string
): Promise<{ status: number; body: string }> {
  const { res, read } = makeRes();
  const handled = await dispatchRoute(
    makeReq('Bearer user-token'),
    res,
    pathname,
    () => {},
    noCtx
  );
  expect(handled).toBe(true);
  return read();
}

beforeAll(() => {
  authTokens.set('user-token', { username: 'alice', permissions: ['read'] });
});

afterAll(() => {
  authTokens.clear();
});

describe('凭据读接口：普通用户被 403 拦在 handler 之前', () => {
  for (const pathname of [
    '/v1/channels',
    '/v1/mcp/marketplace/installed',
    '/v1/settings/tts.providerConfigs',
  ]) {
    it(`GET ${pathname} ⇒ 403 且响应不含配置`, async () => {
      const { status, body } = await call(pathname);
      expect(status).toBe(403);
      const parsed = JSON.parse(body) as {
        error?: { type?: string };
        value?: unknown;
        config?: unknown;
      };
      expect(parsed.error?.type).toBe('permission_error');
      expect(parsed.value).toBeUndefined();
      expect(parsed.config).toBeUndefined();
    });
  }
});
