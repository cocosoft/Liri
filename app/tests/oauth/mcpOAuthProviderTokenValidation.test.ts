/**
 * MCPOAuthProvider 令牌响应校验回归（issue #661）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { MCPOAuthProvider } from '@openliri/mcp/auth/MCPOAuthProvider';

let base = '';
let server: http.Server;

beforeEach(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/empty/token') {
        res.end(JSON.stringify({}));
      } else if (req.url === '/blank/token') {
        res.end(JSON.stringify({ access_token: '   ' }));
      } else if (req.url === '/ok-no-refresh/token') {
        res.end(JSON.stringify({ access_token: 'at-2', expires_in: 3600 }));
      } else {
        res.end(
          JSON.stringify({
            access_token: 'at-1',
            refresh_token: 'rt-1',
            expires_in: 3600,
            token_type: 'Bearer',
            scope: 'read write',
          })
        );
      }
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', resolve)
  );
  const port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function makeProvider(tokenUrl: string): MCPOAuthProvider {
  return new MCPOAuthProvider('srv', {
    authorizeUrl: 'https://provider.test/authorize',
    tokenUrl,
    profileUrl: 'https://provider.test/user',
    clientId: 'cid',
    clientSecret: 'sec',
    redirectUri: 'http://localhost/cb',
    scopes: ['fallback'],
  });
}

describe('MCPOAuthProvider 令牌响应校验（issue #661）', () => {
  it('空/空白 access_token 的 authorize 与 refreshToken 被拒绝', async () => {
    for (const path of ['/empty/token', '/blank/token']) {
      const provider = makeProvider(`${base}${path}`);
      await expect(
        provider.authorize({ code: 'c', codeVerifier: 'v' })
      ).rejects.toThrow('access_token');
      await expect(provider.refreshToken('old-rt')).rejects.toThrow(
        'access_token'
      );
    }
  });

  it('正常授权响应返回完整令牌字段', async () => {
    const provider = makeProvider(`${base}/ok/token`);
    const token = await provider.authorize({ code: 'c', codeVerifier: 'v' });
    expect(token.accessToken).toBe('at-1');
    expect(token.refreshToken).toBe('rt-1');
    expect(token.tokenType).toBe('Bearer');
    expect(token.scopes).toEqual(['read', 'write']);
  });

  it('刷新响应缺 refresh_token 时回退旧值，scope 缺省回退 config.scopes', async () => {
    const provider = makeProvider(`${base}/ok-no-refresh/token`);
    const token = await provider.refreshToken('old-rt');
    expect(token.accessToken).toBe('at-2');
    expect(token.refreshToken).toBe('old-rt');
    expect(token.scopes).toEqual(['fallback']);
  });
});
