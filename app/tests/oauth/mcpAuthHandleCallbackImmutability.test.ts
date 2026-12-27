/**
 * MCPAuth handleCallback 令牌引用隔离回归（issue #1610）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setUserDataDirOverride } from '@openliri/infra/environment';
import { createOAuthStorage } from '@openliri/infra/oauth';
import { MCPAuthManager } from '@openliri/mcp/auth/MCPAuth';

let root: string;
let server: http.Server | null = null;
const envSnapshot = new Map<string, string | undefined>();
const envKeys = ['OAUTH_ENCRYPTION_KEY', 'FEATURE_MCP_OAUTH'];

beforeEach(() => {
  for (const key of envKeys) envSnapshot.set(key, process.env[key]);
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
  process.env['FEATURE_MCP_OAUTH'] = 'true';
  root = mkdtempSync(join(tmpdir(), 'liri-mcp-callback-immutable-'));
  setUserDataDirOverride(root);
});

afterEach(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  }
  setUserDataDirOverride(null);
  for (const key of envKeys) {
    const value = envSnapshot.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // 忽略清理失败
  }
});

describe('MCPAuth handleCallback 令牌引用隔离（issue #1610）', () => {
  it('修改 handleCallback 返回值不影响内存 token 与持久化', async () => {
    server = http.createServer((req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'at',
            refresh_token: 'rt',
            expires_in: 3600,
            scope: 'read write',
            token_type: 'Bearer',
          })
        );
      });
    });
    await new Promise<void>((resolve) =>
      server!.listen(0, '127.0.0.1', resolve)
    );
    const port = (server.address() as AddressInfo).port;
    const config = {
      clientId: 'cid',
      authUrl: 'https://provider.test/authorize',
      tokenUrl: `http://127.0.0.1:${port}/token`,
      redirectUri: 'https://provider.test/callback',
      scopes: ['read', 'write'],
    };
    const manager = new MCPAuthManager();
    await (manager as unknown as { ready: Promise<void> }).ready;
    const { state } = await manager.initiateAuth(config as never, 'srv');
    const token = await manager.handleCallback(
      'srv',
      'code-1',
      state,
      config as never
    );
    expect(token.accessToken).toBe('at');
    token.accessToken = 'evil';
    token.scopes?.push('admin');
    expect(await manager.getAccessToken('srv', config as never)).toBe('at');
    const internals = manager as unknown as {
      tokens: Map<string, { scopes?: string[] }>;
    };
    expect(internals.tokens.get('srv')?.scopes).toEqual(['read', 'write']);
    const persisted = await createOAuthStorage().loadToken('srv');
    expect(persisted?.accessToken).toBe('at');
    expect(persisted?.scopes).toEqual(['read', 'write']);
  });
});
