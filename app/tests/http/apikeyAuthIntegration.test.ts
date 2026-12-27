/**
 * API Key 接入请求鉴权回归（issue #131）
 *
 * 锁五件事：
 * ① verifyApiKey 支持有效/无效/过期，并在命中后更新 last_used_at；
 * ② verifyApiKeyRequest / hasValidApiKeyRequest 支持 Bearer sk-... 与 x-api-key；
 * ③ checkAdminRequest：admin key 放行、read key 403、无效/过期 401、无凭据本机基线仍 ok；
 * ④ 过期密钥被拒绝；
 * ⑤ API Key 身份仍为机器级信任（LOCAL_PRINCIPAL），不改写登录会话身份模型。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type http from 'http';
import { Readable } from 'node:stream';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  __resetApiKeysForTest,
  saveApiKeyRecord,
  verifyApiKey,
  verifyApiKeyRequest,
  hasValidApiKeyRequest,
  isApiKeyMethodAllowed,
} from '../../src/infrastructure/http/auth/ApiKeyStore.js';
import {
  handleCreateApiKey,
  handleListApiKeys,
} from '../../src/infrastructure/http/handlers/apikey-handlers.js';
import { checkAdminRequest } from '../../src/infrastructure/http/handlers/auth-handlers.js';
import { resolveRequestPrincipal } from '../../src/infrastructure/http/requestIdentity.js';

function makeReq(body: unknown): http.IncomingMessage {
  const buf = Buffer.from(JSON.stringify(body ?? {}));
  const stream = Readable.from([buf]);
  return Object.assign(stream, {
    method: 'POST',
    headers: { 'content-length': String(buf.length) },
  }) as unknown as http.IncomingMessage;
}

function headersReq(headers: Record<string, string>): http.IncomingMessage {
  return { headers } as unknown as http.IncomingMessage;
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

async function createKey(body: unknown): Promise<{
  status: number;
  body: Record<string, unknown>;
}> {
  const { res, read } = createRes();
  await handleCreateApiKey(makeReq(body), res);
  return read() as { status: number; body: Record<string, unknown> };
}

async function listKeys(): Promise<Array<Record<string, unknown>>> {
  const { res, read } = createRes();
  await handleListApiKeys(makeReq({}), res);
  return read().body as Array<Record<string, unknown>>;
}

beforeEach(() => __resetApiKeysForTest());
afterEach(() => __resetApiKeysForTest());

describe('ApiKeyStore 验证（issue #131）', () => {
  it('verifyApiKey 有效命中、更新 last_used_at、过期与非法拒绝', async () => {
    const created = await createKey({
      name: 'admin-key',
      permissions: ['admin', 'read'],
      expires_in_days: 1,
    });
    const key = String(created.body.key);
    const keyId = String(created.body.id);

    const verified = verifyApiKey(key);
    expect(verified).not.toBeNull();
    expect(verified!.id).toBe(keyId);
    expect(verified!.permissions).toEqual(['admin', 'read']);

    const row = (await listKeys()).find((item) => item.id === keyId);
    expect(typeof row!.last_used_at).toBe('number');

    expect(verifyApiKey('sk-not-a-real-key')).toBeNull();
    expect(verifyApiKey(key, Date.now() + 2 * 86400000)).toBeNull();
  });
});

describe('请求头识别（issue #131）', () => {
  it('Bearer sk- 与 x-api-key 均可识别，非法 Bearer 拒绝', async () => {
    const created = await createKey({ name: 'read-key' });
    const key = String(created.body.key);

    const bearer = headersReq({ authorization: `Bearer ${key}` });
    expect(verifyApiKeyRequest(bearer)?.id).toBe(created.body.id);
    expect(hasValidApiKeyRequest(bearer)).toBe(true);

    const xApiKey = headersReq({ 'x-api-key': key });
    expect(verifyApiKeyRequest(xApiKey)?.id).toBe(created.body.id);
    expect(hasValidApiKeyRequest(xApiKey)).toBe(true);

    const invalid = headersReq({ authorization: 'Bearer sk-bogus' });
    expect(verifyApiKeyRequest(invalid)).toBeNull();
    expect(hasValidApiKeyRequest(invalid)).toBe(false);
  });
});

describe('管理面鉴权（issue #131）', () => {
  it('admin key 放行、read key 403、无效/过期 401、无凭据基线 ok', async () => {
    const adminKey = String(
      (await createKey({ name: 'admin', permissions: ['admin'] })).body.key
    );
    const readKey = String(
      (await createKey({ name: 'read', permissions: ['read'] })).body.key
    );

    expect(
      checkAdminRequest(
        headersReq({ authorization: `Bearer ${adminKey}` })
      )
    ).toBe('ok');
    expect(checkAdminRequest(headersReq({ 'x-api-key': adminKey }))).toBe('ok');

    expect(
      checkAdminRequest(headersReq({ authorization: `Bearer ${readKey}` }))
    ).toBe('forbidden');
    expect(checkAdminRequest(headersReq({ 'x-api-key': readKey }))).toBe(
      'forbidden'
    );

    expect(
      checkAdminRequest(headersReq({ authorization: 'Bearer sk-invalid' }))
    ).toBe('unauthorized');
    expect(checkAdminRequest(headersReq({ 'x-api-key': 'sk-invalid' }))).toBe(
      'unauthorized'
    );
    expect(checkAdminRequest(headersReq({}))).toBe('ok');

    // 过期 admin key：构造一条已过期记录
    const expiredRaw = 'sk-expired-admin';
    saveApiKeyRecord({
      id: 'expired-id',
      name: 'expired',
      keyHash: createHash('sha256').update(expiredRaw).digest('hex'),
      keyPrefix: expiredRaw.slice(0, 8),
      createdAt: Date.now() - 10000,
      expiresAt: Date.now() - 1,
      permissions: ['admin'],
    });
    expect(
      checkAdminRequest(headersReq({ authorization: `Bearer ${expiredRaw}` }))
    ).toBe('unauthorized');
  });

  it('API Key 仍解析为机器级信任（LOCAL_PRINCIPAL）', async () => {
    const key = String((await createKey({ name: 'machine' })).body.key);
    const principal = await resolveRequestPrincipal(
      headersReq({ authorization: `Bearer ${key}` })
    );
    expect(principal.userId).toBe('local');
    expect(principal.tenantId).toBe('local');
  });
});

describe('API Key 方法级权限（issue #153）', () => {
  it('read 仅允许安全方法，write/admin 允许全部，空权限拒绝', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS', 'get']) {
      expect(isApiKeyMethodAllowed(['read'], method)).toBe(true);
    }
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(isApiKeyMethodAllowed(['read'], method)).toBe(false);
      expect(isApiKeyMethodAllowed(['write'], method)).toBe(true);
      expect(isApiKeyMethodAllowed(['admin'], method)).toBe(true);
      expect(isApiKeyMethodAllowed([], method)).toBe(false);
    }
    expect(isApiKeyMethodAllowed(['write'], 'GET')).toBe(true);
    expect(isApiKeyMethodAllowed(['admin'], 'GET')).toBe(true);
    expect(isApiKeyMethodAllowed([], 'GET')).toBe(false);
  });

  it('Authorization Bearer 存在时不回落 x-api-key', async () => {
    const key = String((await createKey({ name: 'read-key' })).body.key);

    expect(
      verifyApiKeyRequest(
        headersReq({
          authorization: 'Bearer login-session-token',
          'x-api-key': key,
        })
      )
    ).toBeNull();
    expect(
      verifyApiKeyRequest(
        headersReq({
          authorization: 'Bearer sk-invalid',
          'x-api-key': key,
        })
      )
    ).toBeNull();
    expect(
      verifyApiKeyRequest(headersReq({ 'x-api-key': key }))?.id
    ).toBeDefined();
  });

  it('LocalHTTPService 接线方法级权限校验与 403 分支', () => {
    const src = readFileSync(
      new URL(
        '../../src/infrastructure/http/LocalHTTPService.ts',
        import.meta.url
      ),
      'utf8'
    );
    expect(src).toContain('isApiKeyMethodAllowed(apiKey.permissions, method)');
    expect(src).toContain("type: 'permission_error'");
  });
});
