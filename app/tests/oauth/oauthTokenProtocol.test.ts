/**
 * OAuth token 端点协议回归（issue #127）
 *
 * 锁三件事：
 * ① OAuthClient 的 exchange/refresh/revoke 使用 x-www-form-urlencoded（不是 JSON）；
 * ② EnhancedOAuthClient 的 exchange/refresh 使用表单编码；
 * ③ EnhancedOAuthClient 拒绝缺 access_token 的响应，expires_in 缺省 3600。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { OAuthClient } from '@openliri/infra/oauth';
import { EnhancedOAuthClient } from '@openliri/infra/oauth/services/EnhancedOAuthClient';

interface CapturedRequest {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

let server: http.Server;
let baseUrl = '';
const captured: CapturedRequest[] = [];
const originalFetch = globalThis.fetch;
let fetchCalls: Array<{ url: string; init: RequestInit | undefined }> = [];

beforeEach(async () => {
  captured.length = 0;
  fetchCalls = [];
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      captured.push({
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if ((req.url ?? '').includes('revoke')) {
        res.end(JSON.stringify({ ok: true }));
      } else {
        res.end(
          JSON.stringify({
            access_token: 'at-123',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'rt-456',
            scope: 'read write',
          })
        );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const config = () =>
  ({
    authorizeUrl: `${baseUrl}/authorize`,
    tokenUrl: `${baseUrl}/token`,
    clientId: 'cid',
    clientSecret: 'client-secret',
    redirectUri: 'http://localhost/callback',
    scopes: ['read', 'write'],
  }) as never;

describe('OAuthClient 表单编码（issue #127）', () => {
  it('exchangeCodeForTokens 使用 form-urlencoded 并正确编码参数', async () => {
    const client = new OAuthClient(config());
    const raw = await client.exchangeCodeForTokens(
      config(),
      'auth code',
      'verifier-1',
      'http://localhost/callback'
    );
    expect(raw.access_token).toBe('at-123');

    const req = captured[0]!;
    expect(String(req.headers['content-type'])).toContain(
      'application/x-www-form-urlencoded'
    );
    expect(req.headers['content-length']).toBe(
      String(Buffer.byteLength(req.body, 'utf8'))
    );
    expect(req.body.trim().startsWith('{')).toBe(false);
    const params = new URLSearchParams(req.body);
    expect(params.get('grant_type')).toBe('authorization_code');
    expect(params.get('code')).toBe('auth code');
    expect(params.get('code_verifier')).toBe('verifier-1');
    expect(params.get('redirect_uri')).toBe('http://localhost/callback');
    expect(params.get('client_id')).toBe('cid');
    expect(params.get('client_secret')).toBe('client-secret');
  });

  it('refreshToken / revokeToken 使用 form-urlencoded', async () => {
    const client = new OAuthClient(config());
    await client.refreshToken(config(), 'refresh-token-1', ['read']);
    await client.revokeToken({
      token: 'access-1',
      tokenTypeHint: 'access_token',
    });

    const refreshReq = captured[0]!;
    expect(String(refreshReq.headers['content-type'])).toContain(
      'application/x-www-form-urlencoded'
    );
    const refreshParams = new URLSearchParams(refreshReq.body);
    expect(refreshParams.get('grant_type')).toBe('refresh_token');
    expect(refreshParams.get('refresh_token')).toBe('refresh-token-1');
    expect(refreshParams.get('scope')).toBe('read');

    const revokeReq = captured[1]!;
    expect(String(revokeReq.headers['content-type'])).toContain(
      'application/x-www-form-urlencoded'
    );
    const revokeParams = new URLSearchParams(revokeReq.body);
    expect(revokeParams.get('token')).toBe('access-1');
    expect(revokeParams.get('token_type_hint')).toBe('access_token');
  });
});

describe('EnhancedOAuthClient 表单编码与响应校验（issue #127）', () => {
  const metadata = {
    issuer: 'https://issuer.example',
    authorizationEndpoint: 'https://issuer.example/auth',
    tokenEndpoint: 'https://issuer.example/token',
    responseTypesSupported: ['code'],
    subjectTypesSupported: ['public'],
    idTokenSigningAlgValuesSupported: ['RS256'],
    codeChallengeMethodsSupported: ['S256'],
  } as never;

  function stubFetch(responseBody: Record<string, unknown>) {
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit
    ) => {
      fetchCalls.push({ url: String(input), init });
      return new Response(JSON.stringify(responseBody), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
  }

  it('exchange/refresh 发送表单 body', async () => {
    stubFetch({
      access_token: 'enh-at',
      refresh_token: 'enh-rt',
      expires_in: 7200,
      token_type: 'Bearer',
      scope: 'read write',
    });
    const client = new EnhancedOAuthClient({
      issuer: 'https://issuer.example',
      clientId: 'cid',
      clientSecret: 'sec',
      redirectUri: 'http://localhost/cb',
      metadata,
      scopes: ['read'],
    });
    await client.initialize();
    const token = await client.exchangeCodeForToken({
      code: 'code-1',
      codeVerifier: 'verifier-1',
    });
    expect(token.accessToken).toBe('enh-at');

    const init = fetchCalls[0]!.init!;
    const headers = init.headers as Record<string, string>;
    expect(headers['Content-Type']).toContain(
      'application/x-www-form-urlencoded'
    );
    const params = new URLSearchParams(String(init.body));
    expect(params.get('grant_type')).toBe('authorization_code');
    expect(params.get('code')).toBe('code-1');
    expect(params.get('code_verifier')).toBe('verifier-1');
    expect(params.get('client_secret')).toBe('sec');

    await client.refreshToken('enh-rt');
    const refreshInit = fetchCalls[1]!.init!;
    const refreshParams = new URLSearchParams(String(refreshInit.body));
    expect(refreshParams.get('grant_type')).toBe('refresh_token');
    expect(refreshParams.get('refresh_token')).toBe('enh-rt');
  });

  it('缺少 access_token 时抛错；expires_in 缺省为 3600', async () => {
    stubFetch({ token_type: 'Bearer' });
    const client = new EnhancedOAuthClient({
      issuer: 'https://issuer.example',
      clientId: 'cid',
      redirectUri: 'http://localhost/cb',
      metadata,
    });
    await client.initialize();
    await expect(client.refreshToken('rt')).rejects.toThrow();

    stubFetch({ access_token: 'only-access' });
    const before = Date.now();
    const token = await client.refreshToken('rt');
    const after = Date.now();
    expect(token.accessToken).toBe('only-access');
    expect(token.expiresAt).toBeGreaterThanOrEqual(before + 3600 * 1000);
    expect(token.expiresAt).toBeLessThanOrEqual(after + 3600 * 1000);
  });
});
