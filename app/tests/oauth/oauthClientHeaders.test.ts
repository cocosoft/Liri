/**
 * OAuthClient 请求头兼容性回归（issue #225）
 */
import { describe, expect, it } from 'bun:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { OAuthClient } from '@openliri/infra/oauth/services/OAuthClient';
import type { OAuthConfig } from '@openliri/infra/oauth/types';

describe('OAuthClient 请求头（issue #225）', () => {
  it('POST/GET 默认带 User-Agent，userinfo GET 带 Accept JSON，自定义头可覆盖', async () => {
    const captured: Array<{
      path: string;
      headers: http.IncomingHttpHeaders;
    }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        captured.push({
          path: req.url ?? '',
          headers: req.headers,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.url === '/user') {
          res.end(JSON.stringify({ id: 1, login: 'octo', name: 'Octo' }));
        } else if (req.url === '/token') {
          res.end(
            JSON.stringify({
              access_token: 'tok',
              token_type: 'Bearer',
              expires_in: 3600,
            })
          );
        } else {
          res.end(JSON.stringify({ ok: true }));
        }
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    try {
      const port = (server.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${port}`;
      const config: OAuthConfig = {
        authorizeUrl: `${baseUrl}/authorize`,
        tokenUrl: `${baseUrl}/token`,
        profileUrl: `${baseUrl}/user`,
        clientId: 'cid',
        clientSecret: 'sec',
        redirectUri: 'http://localhost/cb',
        scopes: ['read'],
      };
      const client = new OAuthClient(config);

      await client.exchangeCodeForTokens(
        config,
        'code',
        'verifier-1',
        'http://localhost/cb'
      );
      await client.getUserInfo('access-token');
      await client.httpPostForm(
        `${baseUrl}/custom`,
        { a: '1' },
        { 'User-Agent': 'Custom-Agent' }
      );

      const tokenReq = captured.find((entry) => entry.path === '/token');
      const userReq = captured.find((entry) => entry.path === '/user');
      const customReq = captured.find((entry) => entry.path === '/custom');
      expect(tokenReq?.headers['user-agent']).toBeTruthy();
      expect(userReq?.headers['user-agent']).toBeTruthy();
      expect(String(userReq?.headers['accept'])).toContain('application/json');
      expect(userReq?.headers['authorization']).toBe('Bearer access-token');
      expect(customReq?.headers['user-agent']).toBe('Custom-Agent');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
