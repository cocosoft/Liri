/**
 * MCPAuth 持久化 token 启动加载等待回归（issue #504）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setUserDataDirOverride } from '@openliri/infra/environment';
import { createOAuthStorage } from '@openliri/infra/oauth';
import { MCPAuthManager } from '@openliri/mcp/auth/MCPAuth';

let root: string;
const envSnapshot = new Map<string, string | undefined>();
const envKeys = ['OAUTH_ENCRYPTION_KEY', 'FEATURE_MCP_OAUTH'];

beforeEach(() => {
  for (const key of envKeys) envSnapshot.set(key, process.env[key]);
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
  process.env['FEATURE_MCP_OAUTH'] = 'true';
  root = mkdtempSync(join(tmpdir(), 'liri-mcp-persisted-race-'));
  setUserDataDirOverride(root);
});

afterEach(() => {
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

async function seedPersistedToken(): Promise<void> {
  await createOAuthStorage().saveToken('srv', {
    accessToken: 'persisted-at',
    refreshToken: 'persisted-rt',
    expiresAt: Date.now() + 60 * 60 * 1000,
    scopes: ['read'],
  });
}

function makeConfig() {
  return {
    clientId: 'cid',
    authUrl: 'https://provider.test/authorize',
    tokenUrl: 'http://127.0.0.1:1/token',
    redirectUri: 'https://provider.test/callback',
  };
}

describe('MCPAuth 持久化加载等待（issue #504）', () => {
  it('构造后立即 getAccessToken 能读到预持久化 token（无需 clientSecret）', async () => {
    await seedPersistedToken();
    const manager = new MCPAuthManager();
    const config = makeConfig();
    expect(await manager.getAccessToken('srv', config)).toBe('persisted-at');
    expect(manager.hasToken('srv')).toBe(true);
  });

  it('构造后立即 revokeToken 等待加载并清理持久化 token', async () => {
    await seedPersistedToken();
    const manager = new MCPAuthManager();
    await manager.revokeToken('srv', makeConfig());
    expect(await createOAuthStorage().loadToken('srv')).toBeNull();
    expect(manager.hasToken('srv')).toBe(false);
  });
});
