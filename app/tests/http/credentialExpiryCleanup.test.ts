/**
 * 过期会话与 API Key 清理回归（issue #168）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type http from 'http';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AuthUserStore } from '../../src/infrastructure/http/auth/AuthUserStore.js';
import {
  __setAuthUserStoreForTest,
  authTokens,
  handleAuthLogin,
  pruneExpiredAuthTokens,
} from '../../src/infrastructure/http/handlers/auth-handlers.js';
import {
  __resetApiKeysForTest,
  listApiKeyRecords,
  saveApiKeyRecord,
  verifyApiKey,
} from '../../src/infrastructure/http/auth/ApiKeyStore.js';
import {
  handleCreateApiKey,
  handleListApiKeys,
} from '../../src/infrastructure/http/handlers/apikey-handlers.js';

const tokenKeys = [
  'expired-test-token',
  'valid-test-token',
  'legacy-test-token',
];
let root: string;

function makeReq(payload: unknown): http.IncomingMessage {
  const buf = Buffer.from(JSON.stringify(payload ?? {}));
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
  __resetApiKeysForTest();
  for (const key of tokenKeys) authTokens.delete(key);
});

afterEach(() => {
  __resetApiKeysForTest();
  for (const key of tokenKeys) authTokens.delete(key);
  if (root) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Windows 清理失败不影响断言
    }
  }
});

describe('过期认证会话清理（issue #168）', () => {
  it('pruneExpiredAuthTokens 仅清理过期项并返回数量', () => {
    const now = Date.now();
    authTokens.set('expired-test-token', {
      username: 'a',
      permissions: [],
      expiresAt: now - 1,
    });
    authTokens.set('valid-test-token', {
      username: 'b',
      permissions: [],
      expiresAt: now + 60_000,
    });
    authTokens.set('legacy-test-token', { username: 'c', permissions: [] });

    expect(pruneExpiredAuthTokens(now)).toBe(1);
    expect(authTokens.has('expired-test-token')).toBe(false);
    expect(authTokens.has('valid-test-token')).toBe(true);
    expect(authTokens.has('legacy-test-token')).toBe(true);
  });

  it('登录成功会主动清理过期会话', async () => {
    root = mkdtempSync(join(tmpdir(), 'liri-cred-cleanup-'));
    const store = new AuthUserStore(join(root, 'users.json'));
    store.addUser('root', 'pw', 'admin');
    __setAuthUserStoreForTest(store);
    authTokens.set('expired-test-token', {
      username: 'old',
      permissions: [],
      expiresAt: Date.now() - 1,
    });

    const { res, read } = createRes();
    await handleAuthLogin(makeReq({ username: 'root', password: 'pw' }), res);
    const result = read();
    expect(result.status).toBe(200);
    expect(authTokens.has('expired-test-token')).toBe(false);
    const newToken = result.body.token as string;
    expect(typeof newToken).toBe('string');
    authTokens.delete(newToken);
  });
});

describe('过期 API Key 清理（issue #168）', () => {
  it('listApiKeyRecords 排除并清理过期项，有效项保留', async () => {
    const expiredKey = 'sk-expired-test';
    saveApiKeyRecord({
      id: 'expired-key-id',
      name: 'expired',
      keyHash: createHash('sha256').update(expiredKey).digest('hex'),
      keyPrefix: expiredKey.slice(0, 8),
      createdAt: Date.now() - 10_000,
      expiresAt: Date.now() - 1,
      permissions: ['read'],
    });

    const { res, read } = createRes();
    await handleCreateApiKey(
      makeReq({ name: 'active', permissions: ['write'] }),
      res
    );
    const created = read();
    expect(created.status).toBe(201);

    const active = listApiKeyRecords();
    expect(active.map((record) => record.id)).toEqual([
      created.body.id as string,
    ]);
    expect(verifyApiKey(expiredKey)).toBeNull();

    const listed = createRes();
    await handleListApiKeys(makeReq({}), listed.res);
    const body = listed.read().body as unknown as Array<
      Record<string, unknown>
    >;
    expect(body.map((item) => item.id)).toEqual([created.body.id as string]);
  });
});
