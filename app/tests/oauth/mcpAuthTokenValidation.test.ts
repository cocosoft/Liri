/**
 * MCPAuth token 响应 access_token 校验回归（issue #466）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setUserDataDirOverride } from '@openliri/infra/environment';
import { MCPAuthManager } from '@openliri/mcp/auth/MCPAuth';

let root: string;
let base = '';
let server: http.Server;
const envSnapshot = new Map<string, string | undefined>();
const envKeys = ['OAUTH_ENCRYPTION_KEY', 'FEATURE_MCP_OAUTH'];

beforeEach(async () => {
  for (const key of envKeys) {
    envSnapshot.set(key, process.env[key]);
  }
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
  process.env['FEATURE_MCP_OAUTH'] = 'true';
  root = mkdtempSync(join(tmpdir(), 'liri-mcp-token-validate-'));
  setUserDataDirOverride(root);
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/bad/token') {
        res.end(JSON.stringify({ token_type: 'Bearer', expires_in: 3600 }));
      } else if (req.url === '/good/token') {
        res.end(
          JSON.stringify({
            access_token: 'at-1',
            refresh_token: 'rt-1',
            expires_in: 3600,
            token_type: 'Bearer',
            scope: 'read write',
          })
        );
      } else {
        res.end(JSON.stringify({}));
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
  setUserDataDirOverride(null);
  for (const key of envKeys) {
    const value = envSnapshot.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await new Promise<void>((resolve) => server.close(() => resolve()));
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // 忽略清理失败
  }
});

describe('MCPAuth token 响应校验（issue #466）', () => {
  it('handleCallback 遇到缺少 access_token 的 200 响应时拒绝且不缓存', async () => {
    const manager = new MCPAuthManager();
    const config = {
      clientId: 'cid',
      authUrl: `${base}/authorize`,
      tokenUrl: `${base}/bad/token`,
      redirectUri: `${base}/callback`,
      clientSecret: 'sec',
    };
    const { state } = await manager.initiateAuth(config, 'bad-srv');
    await expect(
      manager.handleCallback('bad-srv', 'code', state, config)
    ).rejects.toThrow('missing access_token');
    expect(manager.hasToken('bad-srv')).toBe(false);
  });

  it('client_credentials 遇到缺少 access_token 的 200 响应时拒绝且不缓存', async () => {
    const manager = new MCPAuthManager();
    const config = {
      clientId: 'cid',
      authUrl: `${base}/authorize`,
      tokenUrl: `${base}/bad/token`,
      redirectUri: `${base}/callback`,
      clientSecret: 'sec',
    };
    await expect(manager.getAccessToken('bad-cc', config)).rejects.toThrow(
      'missing access_token'
    );
    expect(manager.hasToken('bad-cc')).toBe(false);
  });

  it('正常 token 响应仍解析并缓存', async () => {
    const manager = new MCPAuthManager();
    const config = {
      clientId: 'cid',
      authUrl: `${base}/authorize`,
      tokenUrl: `${base}/good/token`,
      redirectUri: `${base}/callback`,
    };
    const { state } = await manager.initiateAuth(config, 'good-srv');
    const token = await manager.handleCallback(
      'good-srv',
      'code',
      state,
      config
    );
    expect(token.accessToken).toBe('at-1');
    expect(token.refreshToken).toBe('rt-1');
    expect(token.scopes).toEqual(['read', 'write']);
    expect(manager.hasToken('good-srv')).toBe(true);
  });
});
