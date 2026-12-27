/**
 * 暴露部署公开注册门控回归（issue #210）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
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

async function register(payload: unknown) {
  const { res, read } = createRes();
  await handleAuthRegister(makeReq(payload), res);
  const result = read();
  const token = result.body.token;
  if (typeof token === 'string') createdTokens.push(token);
  return result;
}

beforeEach(() => {
  for (const key of envKeys) {
    envSnapshot.set(key, process.env[key]);
    delete process.env[key];
  }
  root = mkdtempSync(join(tmpdir(), 'liri-public-register-'));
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

describe('暴露部署公开注册门控（issue #210）', () => {
  it('暴露部署默认拒绝公开注册且不建用户', async () => {
    process.env['LIRI_HTTP_HOST'] = '0.0.0.0';
    const result = await register({ username: 'exposed-a', password: 'pw' });
    expect(result.status).toBe(403);
    expect(store.size).toBe(0);
  });

  it('显式 LIRI_ALLOW_PUBLIC_REGISTER=1 时允许注册', async () => {
    process.env['LIRI_HTTP_HOST'] = '0.0.0.0';
    process.env['LIRI_ALLOW_PUBLIC_REGISTER'] = '1';
    const result = await register({ username: 'exposed-b', password: 'pw' });
    expect(result.status).toBe(201);
    expect(store.getUser('exposed-b')).toBeDefined();
  });

  it('显式值为 false 时仍拒绝', async () => {
    process.env['LIRI_HTTP_HOST'] = '0.0.0.0';
    process.env['LIRI_ALLOW_PUBLIC_REGISTER'] = 'false';
    const result = await register({ username: 'exposed-c', password: 'pw' });
    expect(result.status).toBe(403);
    expect(store.size).toBe(0);
  });

  it('回环部署保持开放注册', async () => {
    process.env['LIRI_HTTP_HOST'] = '127.0.0.1';
    const result = await register({ username: 'loopback-a', password: 'pw' });
    expect(result.status).toBe(201);
    expect(store.getUser('loopback-a')).toBeDefined();
  });
});
