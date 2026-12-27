/**
 * MCPAuth 撤销端点推导回归（issue #467）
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
let captured: Array<{ path: string; body: string }> = [];
const originalKey = process.env['OAUTH_ENCRYPTION_KEY'];

beforeEach(async () => {
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
  root = mkdtempSync(join(tmpdir(), 'liri-mcp-revoke-'));
  setUserDataDirOverride(root);
  captured = [];
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      captured.push({ path: req.url ?? '', body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url?.endsWith('/token') || req.url?.endsWith('/access_token')) {
        const params = new URLSearchParams(body);
        if (params.get('grant_type') === 'authorization_code') {
          res.end(
            JSON.stringify({
              access_token: 'at-1',
              refresh_token: 'rt-1',
              expires_in: 3600,
              token_type: 'Bearer',
            })
          );
          return;
        }
      }
      res.end(JSON.stringify({}));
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
  await new Promise<void>((resolve) => server.close(() => resolve()));
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // 忽略清理失败
  }
});

describe('MCPAuth 撤销端点推导（issue #467）', () => {
  it('tokenUrl 为 /access_token 时跳过远端撤销且不向 token 端点发请求', async () => {
    const manager = new MCPAuthManager();
    const config = {
      clientId: 'cid',
      authUrl: `${base}/authorize`,
      tokenUrl: `${base}/access_token`,
      redirectUri: `${base}/callback`,
      clientSecret: 'sec',
    };
    const { state } = await manager.initiateAuth(config, 'bad-srv');
    await manager.handleCallback('bad-srv', 'code', state, config);
    expect(manager.hasToken('bad-srv')).toBe(true);

    captured = [];
    await manager.revokeToken('bad-srv', config);
    expect(captured).toHaveLength(0);
    expect(manager.hasToken('bad-srv')).toBe(false);
  });

  it('tokenUrl 以 /token 结尾时推导 /revoke 并发送 refresh/access 撤销', async () => {
    const manager = new MCPAuthManager();
    const config = {
      clientId: 'cid',
      authUrl: `${base}/authorize`,
      tokenUrl: `${base}/token`,
      redirectUri: `${base}/callback`,
      clientSecret: 'sec',
    };
    const { state } = await manager.initiateAuth(config, 'good-srv');
    await manager.handleCallback('good-srv', 'code', state, config);

    captured = [];
    await manager.revokeToken('good-srv', config);
    expect(captured).toHaveLength(2);
    expect(captured.map((entry) => entry.path)).toEqual(['/revoke', '/revoke']);
    const first = new URLSearchParams(captured[0]!.body);
    const second = new URLSearchParams(captured[1]!.body);
    expect(first.get('token')).toBe('rt-1');
    expect(first.get('token_type_hint')).toBe('refresh_token');
    expect(second.get('token')).toBe('at-1');
    expect(second.get('token_type_hint')).toBe('access_token');
    expect(manager.hasToken('good-srv')).toBe(false);
  });
});
