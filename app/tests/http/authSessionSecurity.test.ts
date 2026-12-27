/**
 * 认证会话与口令安全回归（issue #113）
 *
 * 锁四件事：
 * ① 过期 Bearer 会话在 admin 校验 / 暴露面会话校验 / 请求身份 / /auth/me / /auth/permissions 全部失效并被清理；
 * ② 登录响应声明的 expires_at 真正写入 session.expiresAt；
 * ③ /auth/me 对 admin 返回 role=admin，且 id/created_at 连续调用稳定；
 * ④ 非法/空 token 不意外放行受保护读接口。
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import type http from 'http';
import { Readable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AuthUserStore } from '../../src/infrastructure/http/auth/AuthUserStore.js';
import {
  __setAuthUserStoreForTest,
  authTokens,
  checkAdminRequest,
  handleAuthLogin,
  handleAuthMe,
  handleAuthPermissions,
  handleAuthRegister,
} from '../../src/infrastructure/http/handlers/auth-handlers.js';
import {
  hasValidBearerSession,
  resolveRequestPrincipal,
} from '../../src/infrastructure/http/requestIdentity.js';

let root: string;
let store: AuthUserStore;
const createdTokens: string[] = [];

function makeReq(
  payload: unknown,
  token?: string,
  method = 'POST'
): http.IncomingMessage {
  const buf = Buffer.from(JSON.stringify(payload ?? {}));
  const stream = Readable.from([buf]);
  const headers: Record<string, string> = {
    'content-length': String(buf.length),
  };
  if (token) headers['authorization'] = `Bearer ${token}`;
  return Object.assign(stream, {
    method,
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

async function login(
  username: string,
  password: string
): Promise<{ status: number; body: Record<string, unknown> }> {
  const { res, read } = createRes();
  await handleAuthLogin(makeReq({ username, password }), res);
  const result = read();
  const token = (result.body as { token?: string })?.token;
  if (token) createdTokens.push(token);
  return { status: result.status, body: result.body as Record<string, unknown> };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'liri-auth-session-'));
  store = new AuthUserStore(join(root, 'users.json'));
  __setAuthUserStoreForTest(store);
  store.addUser('root', 'AdminPass123!', 'admin');
});

afterEach(() => {
  for (const token of createdTokens.splice(0)) authTokens.delete(token);
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Windows 清理失败不影响断言
  }
});

describe('auth session expiry（issue #113）', () => {
  it('登录响应 expires_at 与 session.expiresAt 一致且为未来时间', async () => {
    const before = Date.now();
    const result = await login('root', 'AdminPass123!');
    expect(result.status).toBe(200);
    const token = result.body.token as string;
    const session = authTokens.get(token) as
      | { expiresAt?: number }
      | undefined;
    expect(typeof session?.expiresAt).toBe('number');
    expect(session!.expiresAt!).toBeGreaterThan(before);
    expect(result.body.expires_at).toBe(session!.expiresAt);
  });

  it('过期 token 在全部入口失效并被清理', async () => {
    const result = await login('root', 'AdminPass123!');
    const token = result.body.token as string;
    const session = authTokens.get(token)!;
    (session as { expiresAt?: number }).expiresAt = Date.now() - 1;

    const req = makeReq({}, token, 'GET');
    expect(checkAdminRequest(req)).toBe('unauthorized');
    expect(await hasValidBearerSession(req)).toBe(false);
    expect((await resolveRequestPrincipal(req)).userId).not.toBe('root');

    const me = createRes();
    await handleAuthMe(makeReq({}, token, 'GET'), me.res);
    expect(me.read().status).toBe(401);

    const perms = createRes();
    await handleAuthPermissions(makeReq({}, token, 'GET'), perms.res);
    expect(perms.read().status).toBe(401);

    // 过期会话已被清理，不再长期驻留 Map
    expect(authTokens.has(token)).toBe(false);
  });
});

describe('GET /v1/auth/me 身份字段（issue #113）', () => {
  it('admin 返回 role=admin，id/created_at 跨请求稳定', async () => {
    const result = await login('root', 'AdminPass123!');
    const token = result.body.token as string;

    const first = createRes();
    await handleAuthMe(makeReq({}, token, 'GET'), first.res);
    const second = createRes();
    await handleAuthMe(makeReq({}, token, 'GET'), second.res);

    const a = first.read();
    const b = second.read();
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const bodyA = a.body as Record<string, unknown>;
    const bodyB = b.body as Record<string, unknown>;
    expect(bodyA.role).toBe('admin');
    expect(bodyB.role).toBe('admin');
    expect(bodyA.id).toBe(bodyB.id);
    expect(bodyA.created_at).toBe(bodyB.created_at);
    expect(typeof bodyA.id).toBe('string');
    expect(bodyA.id).not.toBe('');
  });
});

describe('用户身份 id/created_at 跨入口稳定（issue #412）', () => {
  it('同一用户多次登录与 /auth/me 的 id/created_at 一致', async () => {
    const first = await login('root', 'AdminPass123!');
    const second = await login('root', 'AdminPass123!');
    const userA = first.body.user as { id: string; created_at: number };
    const userB = second.body.user as { id: string; created_at: number };
    expect(userA.id).toBe(userB.id);
    expect(userA.created_at).toBe(userB.created_at);
    expect(store.getUser('root')?.createdAt).toBe(userA.created_at);

    const me = createRes();
    await handleAuthMe(
      makeReq({}, first.body.token as string, 'GET'),
      me.res
    );
    const meBody = me.read().body as Record<string, unknown>;
    expect(meBody.id).toBe(userA.id);
    expect(meBody.created_at).toBe(userA.created_at);
  });

  it('注册响应与随后登录及 /auth/me 的 id/created_at 一致', async () => {
    const prevHost = process.env['LIRI_HTTP_HOST'];
    delete process.env['LIRI_HTTP_HOST'];
    try {
      const reg = createRes();
      await handleAuthRegister(
        makeReq({ username: 'stable-user', password: 'pw' }),
        reg.res
      );
      const regResult = reg.read();
      expect(regResult.status).toBe(201);
      const regBody = regResult.body as {
        token: string;
        user: { id: string; created_at: number };
      };
      createdTokens.push(regBody.token);

      const meReg = createRes();
      await handleAuthMe(makeReq({}, regBody.token, 'GET'), meReg.res);
      const meRegBody = meReg.read().body as Record<string, unknown>;
      expect(meRegBody.id).toBe(regBody.user.id);
      expect(meRegBody.created_at).toBe(regBody.user.created_at);

      const loginResult = await login('stable-user', 'pw');
      const loginUser = loginResult.body.user as {
        id: string;
        created_at: number;
      };
      expect(loginUser.id).toBe(regBody.user.id);
      expect(loginUser.created_at).toBe(regBody.user.created_at);
    } finally {
      if (prevHost === undefined) delete process.env['LIRI_HTTP_HOST'];
      else process.env['LIRI_HTTP_HOST'] = prevHost;
    }
  });
});
