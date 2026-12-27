/**
 * BaseOAuthProvider.refreshToken 响应校验回归（issue #611）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { BaseOAuthProvider } from '@openliri/infra/oauth/providers/BaseOAuthProvider';
import type { UserInfo } from '@openliri/infra/oauth/types/OAuthProvider';

class TestProvider extends BaseOAuthProvider {
  id = 'test';
  name = 'Test Provider';

  constructor(tokenUrl: string) {
    super(
      'https://provider.test/authorize',
      tokenUrl,
      'https://provider.test/user',
      'cid',
      'sec',
      'http://localhost/cb',
      ['read']
    );
  }

  protected parseUserInfo(raw: Record<string, unknown>): UserInfo {
    return {
      id: String(raw['id'] ?? 'u'),
      username: String(raw['username'] ?? 'u'),
      email: '',
    };
  }
}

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
      } else {
        res.end(
          JSON.stringify({
            access_token: 'new-at',
            token_type: 'Bearer',
            expires_in: 3600,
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

describe('BaseOAuthProvider 刷新响应校验（issue #611）', () => {
  it('200 响应缺少 access_token 时拒绝', async () => {
    const provider = new TestProvider(`${base}/empty/token`);
    await expect(provider.refreshToken('rt')).rejects.toThrow('access_token');
  });

  it('空白 access_token 被拒绝', async () => {
    const provider = new TestProvider(`${base}/blank/token`);
    await expect(provider.refreshToken('rt')).rejects.toThrow('access_token');
  });

  it('正常响应返回完整 OAuthToken 并保留 refreshToken 回退', async () => {
    const provider = new TestProvider(`${base}/ok/token`);
    const before = Date.now();
    const token = await provider.refreshToken('rt-old');
    expect(token.accessToken).toBe('new-at');
    expect(token.refreshToken).toBe('rt-old');
    expect(token.tokenType).toBe('Bearer');
    expect(token.scopes).toEqual(['read', 'write']);
    expect(token.expiresAt).toBeGreaterThanOrEqual(before + 3600 * 1000);
  });
});
