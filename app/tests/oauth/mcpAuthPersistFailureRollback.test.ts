/**
 * MCPAuth token 持久化失败内存回滚回归（issue #554）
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

type ManagerWithInternals = {
  storage: { saveToken: (key: string, token: unknown) => Promise<void> };
  tokens: Map<string, { accessToken: string }>;
};

beforeEach(async () => {
  for (const key of envKeys) envSnapshot.set(key, process.env[key]);
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
  process.env['FEATURE_MCP_OAUTH'] = 'true';
  root = mkdtempSync(join(tmpdir(), 'liri-mcp-persist-fail-'));
  setUserDataDirOverride(root);
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const params = new URLSearchParams(
        Buffer.concat(chunks).toString('utf8')
      );
      const grant = params.get('grant_type');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/expiring/token' && grant === 'authorization_code') {
        res.end(
          JSON.stringify({
            access_token: 'at-old',
            refresh_token: 'rt-old',
            expires_in: 30,
            token_type: 'Bearer',
          })
        );
        return;
      }
      if (req.url === '/expiring/token' && grant === 'refresh_token') {
        res.end(
          JSON.stringify({
            access_token: 'at-new',
            refresh_token: 'rt-new',
            expires_in: 3600,
            token_type: 'Bearer',
          })
        );
        return;
      }
      res.end(
        JSON.stringify({
          access_token: 'at-normal',
          refresh_token: 'rt-normal',
          expires_in: 3600,
          token_type: 'Bearer',
        })
      );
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

function makeConfig(path: string, clientSecret?: string) {
  return {
    clientId: 'cid',
    authUrl: `${base}/authorize`,
    tokenUrl: `${base}${path}`,
    redirectUri: `${base}/callback`,
    ...(clientSecret ? { clientSecret } : {}),
  };
}

describe('MCPAuth 持久化失败内存回滚（issue #554）', () => {
  it('handleCallback save 失败时不缓存新 token', async () => {
    const manager = new MCPAuthManager();
    const config = makeConfig('/normal/token');
    const { state } = await manager.initiateAuth(config, 'srv');
    (
      manager as unknown as ManagerWithInternals
    ).storage.saveToken = async () => {
      throw new Error('disk full');
    };
    await expect(
      manager.handleCallback('srv', 'code', state, config)
    ).rejects.toThrow('disk full');
    expect(manager.hasToken('srv')).toBe(false);
  });

  it('client_credentials save 失败时不缓存新 token', async () => {
    const manager = new MCPAuthManager();
    (
      manager as unknown as ManagerWithInternals
    ).storage.saveToken = async () => {
      throw new Error('disk full');
    };
    await expect(
      manager.getAccessToken('cc', makeConfig('/normal/token', 'sec'))
    ).rejects.toThrow('disk full');
    expect(manager.hasToken('cc')).toBe(false);
  });

  it('refresh save 失败时保留旧 token，不写入新 token', async () => {
    const manager = new MCPAuthManager();
    const config = makeConfig('/expiring/token');
    const { state } = await manager.initiateAuth(config, 'srv-refresh');
    await manager.handleCallback('srv-refresh', 'code', state, config);
    (
      manager as unknown as ManagerWithInternals
    ).storage.saveToken = async () => {
      throw new Error('disk full');
    };
    await expect(
      manager.getAccessToken('srv-refresh', config)
    ).rejects.toThrow('disk full');
    expect(
      (manager as unknown as ManagerWithInternals).tokens.get('srv-refresh')
        ?.accessToken
    ).toBe('at-old');
  });
});
