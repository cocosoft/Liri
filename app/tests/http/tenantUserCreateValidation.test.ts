/**
 * 租户建号凭据长度校验回归（issue #503）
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
  handleCreateTenantUser,
} from '../../src/infrastructure/http/handlers/auth-handlers.js';

let root: string;
let store: AuthUserStore;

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

function makeRawReq(raw: string): http.IncomingMessage {
  const buf = Buffer.from(raw, 'utf8');
  const stream = Readable.from([buf]);
  return Object.assign(stream, {
    method: 'POST',
    headers: { 'content-length': String(buf.length) },
  }) as unknown as http.IncomingMessage;
}

async function createTenantUser(payload: unknown) {
  const { res, read } = createRes();
  await handleCreateTenantUser(
    makeReq(payload),
    res,
    'acme'
  );
  return read();
}

async function createTenantUserRaw(raw: string) {
  const { res, read } = createRes();
  await handleCreateTenantUser(makeRawReq(raw), res, 'acme');
  return read();
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'liri-tenant-user-validate-'));
  store = new AuthUserStore(join(root, 'users.json'));
  __setAuthUserStoreForTest(store);
});

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // 忽略清理失败
  }
});

describe('租户建号凭据长度校验（issue #503）', () => {
  it('非法 JSON 或非对象 body 返回 400（issue #1269）', async () => {
    for (const raw of ['null', '{bad']) {
      const result = await createTenantUserRaw(raw);
      expect(result.status).toBe(400);
    }
  });

  it('超长用户名返回 400 且不建用户', async () => {
    const longName = 'u'.repeat(101);
    const result = await createTenantUser({
      username: longName,
      password: 'pw',
      role: 'user',
    });
    expect(result.status).toBe(400);
    expect(store.hasUser(longName)).toBe(false);
  });

  it('超长口令返回 400 且不建用户', async () => {
    const result = await createTenantUser({
      username: 'long-pass-user',
      password: 'p'.repeat(1025),
      role: 'user',
    });
    expect(result.status).toBe(400);
    expect(store.hasUser('long-pass-user')).toBe(false);
  });

  it('合法边界（100/1024）与正常创建成功', async () => {
    const boundaryName = 'b'.repeat(100);
    const boundary = await createTenantUser({
      username: boundaryName,
      password: 'p'.repeat(1024),
      role: 'user',
    });
    expect(boundary.status).toBe(201);
    expect(store.getUser(boundaryName)?.tenantId).toBe('acme');

    const normal = await createTenantUser({
      username: 'normal-tenant-user',
      password: 'pw',
      role: 'admin',
    });
    expect(normal.status).toBe(201);
    expect(store.getUser('normal-tenant-user')?.role).toBe('admin');
  });
});
