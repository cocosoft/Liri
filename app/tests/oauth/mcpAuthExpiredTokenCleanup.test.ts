/**
 * MCPAuth 过期持久化 token 清理回归（issue #531）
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
  root = mkdtempSync(join(tmpdir(), 'liri-mcp-expired-cleanup-'));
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

function makeConfig() {
  return {
    clientId: 'cid',
    authUrl: 'https://provider.test/authorize',
    tokenUrl: 'http://127.0.0.1:1/token',
    redirectUri: 'https://provider.test/callback',
  };
}

async function seedToken(serverKey: string, expiresAt: number): Promise<void> {
  await createOAuthStorage().saveToken(serverKey, {
    accessToken: 'at',
    refreshToken: 'rt',
    expiresAt,
    scopes: ['read'],
  });
}

describe('MCPAuth 过期持久化 token 清理（issue #531）', () => {
  it('revokeToken 在内存无 token 时仍清理过期持久化文件', async () => {
    await seedToken('expired-srv', Date.now() - 1000);
    const manager = new MCPAuthManager();
    await manager.revokeToken('expired-srv', makeConfig());
    expect(await createOAuthStorage().loadToken('expired-srv')).toBeNull();
  });

  it('启动加载时清理过期持久化文件且不放入内存', async () => {
    await seedToken('expired-two', Date.now() - 1000);
    const manager = new MCPAuthManager();
    await expect(
      manager.getAccessToken('expired-two', makeConfig())
    ).rejects.toThrow('clientSecret');
    expect(await createOAuthStorage().loadToken('expired-two')).toBeNull();
  });

  it('有效持久化 token 正常加载并保留', async () => {
    await seedToken('valid-srv', Date.now() + 60 * 60 * 1000);
    const manager = new MCPAuthManager();
    expect(await manager.getAccessToken('valid-srv', makeConfig())).toBe('at');
    expect(await createOAuthStorage().loadToken('valid-srv')).not.toBeNull();
  });
});
