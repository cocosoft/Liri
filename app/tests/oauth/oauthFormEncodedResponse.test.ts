/**
 * OAuthClient 表单编码响应解析回归（issue #424）
 */
import { describe, expect, it } from 'bun:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { OAuthClient } from '@openliri/infra/oauth/services/OAuthClient';

function makeConfig(baseUrl: string, tokenPath: string) {
  return {
    authorizeUrl: `${baseUrl}/authorize`,
    tokenUrl: `${baseUrl}${tokenPath}`,
    profileUrl: `${baseUrl}/user`,
    clientId: 'cid',
    clientSecret: 'sec',
    redirectUri: 'http://localhost/cb',
    scopes: ['read'],
  } as never;
}

describe('OAuthClient 响应解析（issue #424）', () => {
  it('支持 form-urlencoded token 响应、裸 key=value 与 JSON，仍拒绝 HTML', async () => {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (req.url === '/form/token') {
          res.writeHead(200, {
            'Content-Type': 'application/x-www-form-urlencoded',
          });
          res.end(
            'access_token=form-token&token_type=Bearer&expires_in=3600&refresh_token=rt&scope=read+write'
          );
        } else if (req.url === '/bare/token') {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('access_token=bare-token&token_type=Bearer');
        } else if (req.url === '/json/token') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              access_token: 'json-token',
              token_type: 'Bearer',
              expires_in: 3600,
            })
          );
        } else {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<html>oops</html>');
        }
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    try {
      const port = (server.address() as AddressInfo).port;
      const base = `http://127.0.0.1:${port}`;

      const formClient = new OAuthClient(makeConfig(base, '/form/token'));
      const form = await formClient.exchangeCodeForTokens(
        makeConfig(base, '/form/token') as never,
        'auth-code',
        'verifier-1',
        'http://localhost/cb'
      );
      expect(form.access_token).toBe('form-token');
      expect(form.refresh_token).toBe('rt');
      expect(String(form.expires_in)).toBe('3600');
      expect(form.token_type).toBe('Bearer');

      const bareClient = new OAuthClient(makeConfig(base, '/bare/token'));
      const bare = await bareClient.exchangeCodeForTokens(
        makeConfig(base, '/bare/token') as never,
        'auth-code',
        'verifier-1',
        'http://localhost/cb'
      );
      expect(bare.access_token).toBe('bare-token');

      const jsonClient = new OAuthClient(makeConfig(base, '/json/token'));
      const json = await jsonClient.exchangeCodeForTokens(
        makeConfig(base, '/json/token') as never,
        'auth-code',
        'verifier-1',
        'http://localhost/cb'
      );
      expect(json.access_token).toBe('json-token');

      const htmlClient = new OAuthClient(makeConfig(base, '/html/token'));
      await expect(
        htmlClient.exchangeCodeForTokens(
          makeConfig(base, '/html/token') as never,
          'auth-code',
          'verifier-1',
          'http://localhost/cb'
        )
      ).rejects.toThrow('Invalid JSON response');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
