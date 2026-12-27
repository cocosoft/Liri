/**
 * Bearer token 空白变体身份解析一致性回归（issue #963）
 */
import { afterEach, describe, expect, it } from 'bun:test';
import type http from 'node:http';
import {
  hasValidBearerSession,
  resolveRequestPrincipal,
} from '../../src/infrastructure/http/requestIdentity.js';
import {
  authTokens,
  checkAdminRequest,
} from '../../src/infrastructure/http/handlers/auth-handlers.js';
import { extractBearerToken } from '../../src/infrastructure/http/LocalHTTPServiceHelpers.js';

function makeReq(authorization?: string): http.IncomingMessage {
  return {
    headers: authorization ? { authorization } : {},
  } as unknown as http.IncomingMessage;
}

afterEach(() => {
  authTokens.delete('tok-user');
  authTokens.delete('tok-admin');
});

describe('Bearer 空白变体身份一致性（issue #963）', () => {
  it('门禁 trim 后通过的 token 在 principal 中解析为真实用户/租户', async () => {
    authTokens.set('tok-user', {
      username: 'alice',
      permissions: ['read', 'write'],
      tenantId: 'acme',
      expiresAt: Date.now() + 60_000,
    });
    for (const auth of ['Bearer  tok-user', 'Bearer tok-user  ']) {
      const req = makeReq(auth);
      expect(await hasValidBearerSession(req)).toBe(true);
      const principal = await resolveRequestPrincipal(req);
      expect(principal.tenantId).toBe('acme');
      expect(principal.userId).toBe('alice');
      expect(principal.roles).toEqual(['user']);
    }
    expect(extractBearerToken(makeReq('Bearer  tok-user'))).toBe('tok-user');
  });

  it('admin 检查与空白 token 未认证语义一致', async () => {
    authTokens.set('tok-admin', {
      username: 'admin',
      permissions: ['admin', 'read', 'write'],
      role: 'admin',
      expiresAt: Date.now() + 60_000,
    });
    expect(checkAdminRequest(makeReq('Bearer  tok-admin'))).toBe('ok');
    expect(checkAdminRequest(makeReq('Bearer   '))).toBe('unauthorized');
    expect(await hasValidBearerSession(makeReq('Bearer   '))).toBe(false);
    const principal = await resolveRequestPrincipal(makeReq('Bearer   '));
    expect(principal.tenantId).toBe('local');
    expect(principal.userId).toBe('local');
  });
});
