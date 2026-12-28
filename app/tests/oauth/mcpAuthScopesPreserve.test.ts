/**
 * MCPAuth scopes 持久化与刷新保留回归（issue #1245）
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
import type { MCPOAuthToken } from '@openliri/mcp/auth/types';

let root: string;
let server: http.Server | null = null;
const envSnapshot = new Map<string, string | undefined>();
const envKeys = ['OAUTH_ENCRYPTION_KEY', 'FEATURE_MCP_OAUTH'];

beforeEach(() => {
  for (const key of envKeys) envSnapshot.set(key, process.env[key]);
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
  process.env['FEATURE_MCP_OAUTH'] = 'true';
  root = mkdtempSync(join(tmpdir(), 'liri-mcp-scopes-'));
  setUserDataDirOverride(root);
});

afterEach(async () => {
  if (server) {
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

describe('MCPAuth scopes 持久化与刷新保留（issue #1245）', () => {
  it('刷新无 scope 保留旧 scopes；obtainNewToken 持久化 scopes', async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => {
        body += chunk.toString();
      });
      req.on('end', () => {
        const params = new URLSearchParams(body);
        const grant = params.get('grant_type');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (grant === 'refresh_token') {
          res.end(
            JSON.stringify({
              access_token: 'new-at',
              expires_in: 3600,
              token_type: 'Bearer',
            })
          );
          return;
        }
        res.end(
          JSON.stringify({
            access_token: 'cc-at',
            expires_in: 3600,
            scope: 'read admin',
          })
        );
      });
    });
    await new Promise<void>((resolve) =>
      server!.listen(0, '127.0.0.1', resolve)
    );
    const port = (server.address() as AddressInfo).port;

    const manager = new MCPAuthManager();
    await (manager as unknown as { ready: Promise<void> }).ready;
    const internals = manager as unknown as {
      tokens: Map<string, MCPOAuthToken>;
    };
    const storage = createOAuthStorage();
    const config = {
      clientId: 'cid',
      clientSecret: 'sec',
      authUrl: 'https://provider.test/authorize',
      tokenUrl: `http://127.0.0.1:${port}/token`,
      redirectUri: 'https://provider.test/callback',
    };

    internals.tokens.set('srv', {
      accessToken: 'old-at',
      refreshToken: 'old-rt',
      expiresAt: Date.now() - 1000,
      scopes: ['read', 'write'],
    });
    const refreshed = await manager.getAccessToken('srv', config as never);
    expect(refreshed).toBe('new-at');
    expect(internals.tokens.get('srv')?.scopes).toEqual(['read', 'write']);
    expect((await storage.loadToken('srv'))?.scopes).toEqual([
      'read',
      'write',
    ]);

    const acquired = await manager.getAccessToken('cli', config as never);
    expect(acquired).toBe('cc-at');
    expect((await storage.loadToken('cli'))?.scopes).toEqual([
      'read',
      'admin',
    ]);
  });
});
