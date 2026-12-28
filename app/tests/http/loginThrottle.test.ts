/**
 * 登录失败限流 handler 回归（issue #224）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type http from 'http';
import { Readable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AuthUserStore } from '../../src/infrastructure/http/auth/AuthUserStore.js';
import { resetLoginAttemptLimiterForTest } from '../../src/infrastructure/http/auth/LoginAttemptLimiter.js';
import {
  __setAuthUserStoreForTest,
  authTokens,
  handleAuthLogin,
} from '../../src/infrastructure/http/handlers/auth-handlers.js';

let root: string;
let store: AuthUserStore;
const createdTokens: string[] = [];

function makeReq(
  payload: unknown,
  remoteAddress: string
): http.IncomingMessage {
  const buf = Buffer.from(JSON.stringify(payload));
  const stream = Readable.from([buf]);
  return Object.assign(stream, {
    method: 'POST',
    socket: { remoteAddress },
    headers: { 'content-length': String(buf.length) },
  }) as unknown as http.IncomingMessage;
}

function createRes(): {
  res: http.ServerResponse;
  read: () => {
    status: number;
    body: Record<string, unknown>;
    headers: Record<string, string>;
  };
} {
  const out = { status: 0, body: '', headers: {} as Record<string, string> };
  const res = {
    writeHead: (code: number, headers?: Record<string, string>) => {
      out.status = code;
      out.headers = headers ?? {};
      return res;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
  } as unknown as http.ServerResponse;
  return {
    res,
    read: () => ({
      status: out.status,
      body: out.body ? JSON.parse(out.body) : {},
      headers: out.headers,
    }),
  };
}

async function login(payload: unknown, remoteAddress = '203.0.113.10') {
  const { res, read } = createRes();
  await handleAuthLogin(makeReq(payload, remoteAddress), res);
  const result = read();
  const token = (result.body as { token?: unknown }).token;
  if (typeof token === 'string') createdTokens.push(token);
  return result;
}

beforeEach(() => {
  resetLoginAttemptLimiterForTest();
  root = mkdtempSync(join(tmpdir(), 'liri-login-throttle-'));
  store = new AuthUserStore(join(root, 'users.json'));
  store.addUser('throttle-user', 'correct-pass', 'user');
  __setAuthUserStoreForTest(store);
});

afterEach(() => {
  for (const token of createdTokens.splice(0)) authTokens.delete(token);
  resetLoginAttemptLimiterForTest();
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // 忽略清理失败
  }
});

describe('登录失败限流（issue #224）', () => {
  it('同一账号+IP 连续 5 次失败后第 6 次返回 429，锁定期间正确密码仍 429', async () => {
    for (let i = 0; i < 5; i++) {
      const failed = await login({
        username: 'throttle-user',
        password: 'wrong-pass',
      });
      expect(failed.status).toBe(401);
    }

    const blocked = await login({
      username: 'throttle-user',
      password: 'wrong-pass',
    });
    expect(blocked.status).toBe(429);
    const blockedError = blocked.body['error'] as
      | { retry_after_ms?: number }
      | undefined;
    expect(Number(blockedError?.retry_after_ms)).toBeGreaterThan(0);
    expect(Number(blocked.headers['Retry-After'])).toBeGreaterThanOrEqual(1);

    const tokensBefore = authTokens.size;
    const correctWhileBlocked = await login({
      username: 'throttle-user',
      password: 'correct-pass',
    });
    expect(correctWhileBlocked.status).toBe(429);
    expect(authTokens.size).toBe(tokensBefore);
  });

  it('其他 IP 不受影响；成功登录后失败计数清零', async () => {
    for (let i = 0; i < 4; i++) {
      await login(
        { username: 'throttle-user', password: 'wrong-pass' },
        '203.0.113.10'
      );
    }
    const success = await login(
      { username: 'throttle-user', password: 'correct-pass' },
      '203.0.113.10'
    );
    expect(success.status).toBe(200);

    for (let i = 0; i < 4; i++) {
      const failed = await login(
        { username: 'throttle-user', password: 'wrong-pass' },
        '203.0.113.10'
      );
      expect(failed.status).toBe(401);
    }

    for (let i = 0; i < 5; i++) {
      await login(
        { username: 'throttle-user', password: 'wrong-pass' },
        '203.0.113.20'
      );
    }
    const otherIp = await login(
      { username: 'throttle-user', password: 'correct-pass' },
      '203.0.113.30'
    );
    expect(otherIp.status).toBe(200);
  });

  it('非法请求体仍 400 且不计入失败次数', async () => {
    for (let i = 0; i < 6; i++) {
      const { res, read } = createRes();
      await handleAuthLogin(makeReq('{invalid-json', '203.0.113.40'), res);
      expect(read().status).toBe(400);
    }
    const failed = await login(
      { username: 'throttle-user', password: 'wrong-pass' },
      '203.0.113.40'
    );
    expect(failed.status).toBe(401);
  });
});
