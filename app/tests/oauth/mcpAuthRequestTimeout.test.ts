/**
 * MCPAuth OAuth 请求超时回归（issue #1254）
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
let server: http.Server | null = null;
const envSnapshot = new Map<string, string | undefined>();
const envKeys = ['OAUTH_ENCRYPTION_KEY', 'FEATURE_MCP_OAUTH'];

beforeEach(() => {
  for (const key of envKeys) envSnapshot.set(key, process.env[key]);
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
  process.env['FEATURE_MCP_OAUTH'] = 'true';
  root = mkdtempSync(join(tmpdir(), 'liri-mcp-timeout-'));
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

describe('MCPAuth OAuth 请求超时（issue #1254）', () => {
  it('token endpoint 挂起时 getAccessToken 在配置超时后 reject', async () => {
    server = http.createServer((req, _res) => {
      req.on('data', () => {});
      // 永不响应，模拟 token endpoint 挂起
    });
    await new Promise<void>((resolve) =>
      server!.listen(0, '127.0.0.1', resolve)
    );
    const port = (server.address() as AddressInfo).port;

    const manager = new MCPAuthManager({ requestTimeoutMs: 100 });
    await (manager as unknown as { ready: Promise<void> }).ready;
    const internals = manager as unknown as {
      tokens: Map<string, unknown>;
    };
    internals.tokens.set('srv', {
      accessToken: 'old-at',
      refreshToken: 'old-rt',
      expiresAt: Date.now() - 1000,
      scopes: ['read'],
    });
    const config = {
      clientId: 'cid',
      authUrl: 'https://provider.test/authorize',
      tokenUrl: `http://127.0.0.1:${port}/token`,
      redirectUri: 'https://provider.test/callback',
    };

    const start = Date.now();
    const call = manager.getAccessToken('srv', config as never);
    call.catch(() => {});
    const outcome = await Promise.race([
      call.then(
        () => 'resolved',
        () => 'rejected'
      ),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve('timeout'), 500)
      ),
    ]);
    expect(outcome).toBe('rejected');
    expect(Date.now() - start).toBeLessThan(1000);
  });
});
