/**
 * OAuthClient.revokeToken 空 token 校验回归（issue #921）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { OAuthClient } from '@openliri/infra/oauth/services/OAuthClient';

let base = '';
let server: http.Server;
let captured: Array<{ path: string; body: string }> = [];

function makeClient(tokenPath = '/token'): OAuthClient {
  return new OAuthClient({
    authorizeUrl: `${base}/authorize`,
    tokenUrl: `${base}${tokenPath}`,
    profileUrl: `${base}/user`,
    clientId: 'cid',
    clientSecret: 'sec',
    redirectUri: 'http://localhost/cb',
    scopes: ['read'],
  } as never);
}

beforeEach(async () => {
  captured = [];
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      captured.push({
        path: req.url ?? '',
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('OAuthClient 撤销空 token 校验（issue #921）', () => {
  it('空/空白 token 拒绝且不发请求（params 与 URL 重载）', async () => {
    const client = makeClient();
    await expect(client.revokeToken({ token: '' })).rejects.toThrow(
      'Revoke token is required'
    );
    await expect(client.revokeToken({ token: '   ' })).rejects.toThrow(
      'Revoke token is required'
    );
    await expect(client.revokeToken(`${base}/revoke`, '')).rejects.toThrow(
      'Revoke token is required'
    );
    expect(captured).toHaveLength(0);
  });

  it('有效 token trim 后发送；无法推导端点仍抛 NO_REVOCATION_URL', async () => {
    const client = makeClient();
    await client.revokeToken({
      token: ' at-1 ',
      tokenTypeHint: 'access_token',
    });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.path).toBe('/revoke');
    const params = new URLSearchParams(captured[0]!.body);
    expect(params.get('token')).toBe('at-1');
    expect(params.get('token_type_hint')).toBe('access_token');

    captured = [];
    const noRevoke = makeClient('/access_token');
    await expect(noRevoke.revokeToken({ token: 'x' })).rejects.toThrow(
      'Revocation endpoint not configured'
    );
    expect(captured).toHaveLength(0);
  });
});
