/**
 * 注册 handler 使用异步建号回归（issue #308）
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import type http from 'http';
import { Readable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AuthUserStore } from '../../src/infrastructure/http/auth/AuthUserStore.js';
import {
  __setAuthUserStoreForTest,
  authTokens,
  handleAuthRegister,
} from '../../src/infrastructure/http/handlers/auth-handlers.js';

let root: string;
let store: AuthUserStore;
const createdTokens: string[] = [];
const envKeys = ['LIRI_HTTP_HOST', 'LIRI_ALLOW_PUBLIC_REGISTER'];
const envSnapshot = new Map<string, string | undefined>();

function makeReq(payload: unknown): http.IncomingMessage {
  const buf = Buffer.from(JSON.stringify(payload));
  const stream = Readable.from([buf]);
  return Object.assign(stream, {
    method: 'POST',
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
  for (const key of envKeys) {
    envSnapshot.set(key, process.env[key]);
    delete process.env[key];
  }
  root = mkdtempSync(join(tmpdir(), 'liri-register-async-'));
  store = new AuthUserStore(join(root, 'users.json'));
  __setAuthUserStoreForTest(store);
});

afterEach(() => {
  for (const token of createdTokens.splice(0)) authTokens.delete(token);
  for (const key of envKeys) {
    const value = envSnapshot.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // 忽略清理失败
  }
});

describe('注册 handler 异步建号（issue #308）', () => {
  it('handleAuthRegister 调用 addUserAsync 而不是同步 addUser', async () => {
    const asyncSpy = spyOn(store, 'addUserAsync');
    const syncSpy = spyOn(store, 'addUser');
    const { res, read } = createRes();
    await handleAuthRegister(
      makeReq({ username: 'async-register', password: 'pw' }),
      res
    );
    const result = read();
    const token = result.body['token'];
    if (typeof token === 'string') createdTokens.push(token);

    expect(result.status).toBe(201);
    expect(asyncSpy).toHaveBeenCalledTimes(1);
    expect(syncSpy).not.toHaveBeenCalled();
    asyncSpy.mockRestore();
    syncSpy.mockRestore();
  });
});
