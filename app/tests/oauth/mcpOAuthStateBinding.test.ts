/**
 * MCP OAuth state 绑定 serverKey 回归（issue #309）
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
const originalKey = process.env['OAUTH_ENCRYPTION_KEY'];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'liri-mcp-oauth-state-'));
  setUserDataDirOverride(root);
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
});

afterEach(() => {
  setUserDataDirOverride(null);
  if (originalKey === undefined) delete process.env['OAUTH_ENCRYPTION_KEY'];
  else process.env['OAUTH_ENCRYPTION_KEY'] = originalKey;
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // 忽略清理失败
  }
});

describe('MCP OAuth state 绑定 serverKey（issue #309）', () => {
  it('A 服务器 state 用于 B 服务器回调被拒绝且不触发网络交换', async () => {
    const manager = new MCPAuthManager();
    const config = {
      clientId: 'cid',
      authUrl: 'https://provider.test/authorize',
      tokenUrl: 'http://127.0.0.1:1/token',
      redirectUri: 'http://localhost/callback',
    };
    const { state } = await manager.initiateAuth(config, 'server-a');

    await expect(
      manager.handleCallback('server-b', 'code', state, config)
    ).rejects.toThrow('OAuth state does not match server');

    // 跨 server 拒绝后 state 已被消费，同 server 也不能复用
    await expect(
      manager.handleCallback('server-a', 'code', state, config)
    ).rejects.toThrow('Invalid OAuth state');
  });

  it('同服务器回调正常交换并一次性消费 state', async () => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'access-1',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'refresh-1',
          })
        );
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    try {
      const port = (server.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${port}`;
      const config = {
        clientId: 'cid',
        authUrl: `${baseUrl}/authorize`,
        tokenUrl: `${baseUrl}/token`,
        redirectUri: `${baseUrl}/callback`,
      };
      const manager = new MCPAuthManager();
      const { state } = await manager.initiateAuth(config, 'server-a');
      const token = await manager.handleCallback(
        'server-a',
        'auth-code',
        state,
        config
      );
      expect(token.accessToken).toBe('access-1');
      await expect(
        manager.handleCallback('server-a', 'auth-code', state, config)
      ).rejects.toThrow('Invalid OAuth state');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
