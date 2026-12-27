/**
 * MCPAuth 刷新失败清理持久化 token 回归（issue #490）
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
let base = '';
let server: http.Server;
const originalKey = process.env['OAUTH_ENCRYPTION_KEY'];
const originalFeature = process.env['FEATURE_MCP_OAUTH'];

beforeEach(async () => {
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
  process.env['FEATURE_MCP_OAUTH'] = 'true';
  root = mkdtempSync(join(tmpdir(), 'liri-mcp-refresh-cleanup-'));
  setUserDataDirOverride(root);
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const params = new URLSearchParams(
        Buffer.concat(chunks).toString('utf8')
      );
      const grant = params.get('grant_type');
      if (req.url === '/ok/token' && grant === 'refresh_token') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'at-2',
            refresh_token: 'rt-2',
            expires_in: 3600,
            token_type: 'Bearer',
          })
        );
        return;
      }
      if (grant === 'authorization_code') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'at-1',
            refresh_token: 'rt-1',
            expires_in: 1,
            token_type: 'Bearer',
          })
        );
        return;
      }
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_grant' }));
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
  if (originalKey === undefined) delete process.env['OAUTH_ENCRYPTION_KEY'];
  else process.env['OAUTH_ENCRYPTION_KEY'] = originalKey;
  if (originalFeature === undefined) delete process.env['FEATURE_MCP_OAUTH'];
  else process.env['FEATURE_MCP_OAUTH'] = originalFeature;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // 忽略清理失败
  }
});

describe('MCPAuth 刷新失败清理持久化 token（issue #490）', () => {
  it('refresh 返回 400 时同时清除内存与持久化 token', async () => {
    const manager = new MCPAuthManager();
    const config = {
      clientId: 'cid',
      authUrl: `${base}/authorize`,
      tokenUrl: `${base}/token`,
      redirectUri: `${base}/callback`,
      clientSecret: 'sec',
    };
    const { state } = await manager.initiateAuth(config, 'srv');
    await manager.handleCallback('srv', 'code', state, config);
    expect(manager.hasToken('srv')).toBe(true);

    const storage = createOAuthStorage();
    expect(await storage.loadToken('srv')).not.toBeNull();

    await expect(manager.getAccessToken('srv', config)).rejects.toThrow(
      'refresh failed'
    );
    expect(manager.hasToken('srv')).toBe(false);
    expect(await storage.loadToken('srv')).toBeNull();
  });

  it('正常刷新成功更新内存与持久化 token', async () => {
    const manager = new MCPAuthManager();
    const config = {
      clientId: 'cid',
      authUrl: `${base}/authorize`,
      tokenUrl: `${base}/ok/token`,
      redirectUri: `${base}/callback`,
      clientSecret: 'sec',
    };
    const { state } = await manager.initiateAuth(config, 'srv-ok');
    await manager.handleCallback('srv-ok', 'code', state, config);

    expect(await manager.getAccessToken('srv-ok', config)).toBe('at-2');
    const persisted = await createOAuthStorage().loadToken('srv-ok');
    expect(persisted?.accessToken).toBe('at-2');
    expect(persisted?.refreshToken).toBe('rt-2');
  });
});
