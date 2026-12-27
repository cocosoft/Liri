/**
 * 登录/注册输入校验与 /v1/auth/permissions 映射回归（issue #125）
 *
 * 锁三件事：
 * ① 非法 JSON、非字符串/空白/超长 username/password ⇒ 400，不写入用户；
 * ② 合法登录/注册保持原有状态码；
 * ③ /v1/auth/permissions 只输出合法 read/write/admin 映射，未知权限不出现。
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
  handleAuthLogin,
  handleAuthPermissions,
  handleAuthRegister,
} from '../../src/infrastructure/http/handlers/auth-handlers.js';

let root: string;
let store: AuthUserStore;
const createdTokens: string[] = [];

function makeReq(payload: unknown, token?: string): http.IncomingMessage {
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const buf = Buffer.from(raw);
  const stream = Readable.from([buf]);
  const headers: Record<string, string> = {
    'content-length': String(buf.length),
  };
  if (token) headers['authorization'] = `Bearer ${token}`;
  return Object.assign(stream, {
    method: 'POST',
    headers,
  }) as unknown as http.IncomingMessage;
}

function createRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: unknown };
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
      body: out.body ? JSON.parse(out.body) : undefined,
    }),
  };
}

async function call(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>,
  payload: unknown,
  token?: string
): Promise<{ status: number; body: unknown }> {
  const { res, read } = createRes();
  await handler(makeReq(payload, token), res);
  const result = read();
  const body = result.body as { token?: string } | undefined;
  if (body?.token) createdTokens.push(body.token);
  return result;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'liri-auth-input-'));
  store = new AuthUserStore(join(root, 'users.json'));
  store.addUser('root', 'pw', 'admin');
  __setAuthUserStoreForTest(store);
});

afterEach(() => {
  for (const token of createdTokens.splice(0)) authTokens.delete(token);
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // 忽略 Windows 清理失败
  }
});

const invalidPayloads: unknown[] = [
  '{',
  { username: 123, password: 'pw' },
  { username: { evil: true }, password: 'pw' },
  { username: '   ', password: 'pw' },
  { username: 'ok', password: 123 },
  { username: 'ok', password: 123456 },
  { username: 'x'.repeat(101), password: 'pw' },
  { username: 'ok', password: 'x'.repeat(1025) },
];

describe('登录/注册输入校验（issue #125）', () => {
  it('非法 JSON / 类型 / 空白 / 超长凭据均返回 400 且不建用户', async () => {
    const before = store.size;
    for (const payload of invalidPayloads) {
      const login = await call(handleAuthLogin, payload);
      expect(login.status).toBe(400);
      const register = await call(handleAuthRegister, payload);
      expect(register.status).toBe(400);
    }
    expect(store.size).toBe(before);
  });

  it('合法登录返回 200，合法注册返回 201', async () => {
    const login = await call(handleAuthLogin, {
      username: 'root',
      password: 'pw',
    });
    expect(login.status).toBe(200);
    const register = await call(handleAuthRegister, {
      username: 'newbie',
      password: 'pw',
    });
    expect(register.status).toBe(201);
    expect(store.hasUser('newbie')).toBe(true);
  });
});

describe('GET /v1/auth/permissions 映射（issue #125）', () => {
  it('未知权限被忽略，合法权限 scope/level 一致', async () => {
    const login = await call(handleAuthLogin, {
      username: 'root',
      password: 'pw',
    });
    const token = (login.body as { token: string }).token;
    const session = authTokens.get(token)!;
    session.permissions = ['read', 'write', 'admin', 'mystery'];

    const { res, read } = createRes();
    await handleAuthPermissions(makeReq({}, token), res);
    const result = read();
    expect(result.status).toBe(200);
    const list = result.body as Array<{
      scope: string;
      level: string;
      description: string;
    }>;
    expect(list.map((item) => item.scope)).toEqual([
      'read',
      'write',
      'admin',
    ]);
    for (const item of list) {
      expect(item.level).toBe(item.scope);
      expect(item.description.length).toBeGreaterThan(0);
    }
  });
});
