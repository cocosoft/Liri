/**
 * 登录 handler 使用异步 scrypt 校验回归（issue #298）
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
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

function makeReq(payload: unknown): http.IncomingMessage {
  const buf = Buffer.from(JSON.stringify(payload));
  const stream = Readable.from([buf]);
  return Object.assign(stream, {
    method: 'POST',
    socket: { remoteAddress: '198.51.100.7' },
    headers: { 'content-length': String(buf.length) },
  }) as unknown as http.IncomingMessage;
}

function createRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: Record<string, unknown> };
} {
  const out = { status: 0, body: '' };
  const res = {
    writeHead: (code: number) => {
      out.status = code;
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
    }),
  };
}

beforeEach(() => {
  resetLoginAttemptLimiterForTest();
  root = mkdtempSync(join(tmpdir(), 'liri-login-async-'));
  store = new AuthUserStore(join(root, 'users.json'));
  store.addUser('async-login', 'correct-pass', 'user');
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

describe('登录 handler 异步校验（issue #298）', () => {
  it('handleAuthLogin 调用 verifyAsync 而不是同步 verify', async () => {
    const asyncSpy = spyOn(store, 'verifyAsync');
    const syncSpy = spyOn(store, 'verify');
    const { res, read } = createRes();
    await handleAuthLogin(
      makeReq({ username: 'async-login', password: 'correct-pass' }),
      res
    );
    const result = read();
    const token = result.body['token'];
    if (typeof token === 'string') createdTokens.push(token);

    expect(result.status).toBe(200);
    expect(asyncSpy).toHaveBeenCalledTimes(1);
    expect(syncSpy).not.toHaveBeenCalled();
    asyncSpy.mockRestore();
    syncSpy.mockRestore();
  });
});
