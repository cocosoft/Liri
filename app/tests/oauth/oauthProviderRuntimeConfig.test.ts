/**
 * OAuth Provider 运行时配置回归（issue #189）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOAuthProviderStore } from '@openliri/infra/oauth/OAuthProviderStore';
import { resolveOAuthLoginConfig } from '../../src/commands/login/oauthFlow.js';

const envKeys = [
  'OAUTH_ENCRYPTION_KEY',
  'OAUTH_GITHUB_CLIENT_ID',
  'OAUTH_GITHUB_CLIENT_SECRET',
  'OAUTH_GITHUB_REDIRECT_URI',
];
const envSnapshot = new Map<string, string | undefined>();
const tmpDirs: string[] = [];

beforeEach(() => {
  for (const key of envKeys) {
    envSnapshot.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
});

afterEach(() => {
  for (const key of envKeys) {
    const value = envSnapshot.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of tmpDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // 忽略清理失败
    }
  }
});

function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), 'liri-oauth-provider-runtime-'));
  tmpDirs.push(dir);
  const file = join(dir, 'providers.json');
  return { file, store: createOAuthProviderStore(file) };
}

describe('OAuthProviderStore.resolveProvider（issue #189）', () => {
  it('configured provider 解密返回，disabled 返回 null', () => {
    const { store } = makeStore();
    store.updateProvider('github', {
      clientId: 'cfg-cid',
      clientSecret: 'cfg-secret',
      redirectUri: 'http://localhost/cb',
      scopes: ['read:user'],
      enabled: true,
    });

    const resolved = store.resolveProvider('github');
    expect(resolved).toEqual({
      id: 'github',
      name: 'github',
      clientId: 'cfg-cid',
      clientSecret: 'cfg-secret',
      redirectUri: 'http://localhost/cb',
      scopes: ['read:user'],
      enabled: true,
      source: 'configured',
    });

    store.updateProvider('github', { enabled: false });
    expect(store.resolveProvider('github')).toBeNull();
  });

  it('clientSecret 传空字符串表示清除', () => {
    const { store } = makeStore();
    store.updateProvider('github', {
      clientId: 'cfg-cid',
      clientSecret: 'cfg-secret',
    });
    expect(store.listProviders().find((p) => p.id === 'github')?.hasClientSecret).toBe(
      true
    );
    expect(store.resolveProvider('github')?.clientSecret).toBe('cfg-secret');

    store.updateProvider('github', { clientSecret: '' });
    expect(store.listProviders().find((p) => p.id === 'github')?.hasClientSecret).toBe(
      false
    );
    expect(store.resolveProvider('github')?.clientSecret).toBeUndefined();
  });

  it('env 优先且不读取损坏的 providers.json', () => {
    const { file, store } = makeStore();
    writeFileSync(file, '{broken');
    process.env['OAUTH_GITHUB_CLIENT_ID'] = 'env-cid';
    process.env['OAUTH_GITHUB_CLIENT_SECRET'] = 'env-secret';
    process.env['OAUTH_GITHUB_REDIRECT_URI'] = 'http://env/cb';

    const resolved = store.resolveProvider('github');
    expect(resolved).toMatchObject({
      id: 'github',
      clientId: 'env-cid',
      clientSecret: 'env-secret',
      redirectUri: 'http://env/cb',
      source: 'env',
    });
  });
});

describe('/login --oauth 使用 configured provider（issue #189）', () => {
  it('env 未配置时 resolveOAuthLoginConfig 从 store 解析', () => {
    const { store } = makeStore();
    store.updateProvider('github', {
      clientId: 'cfg-cid',
      clientSecret: 'cfg-secret',
      redirectUri: 'http://localhost/cb2',
      scopes: ['read:user', 'repo'],
    });

    const config = resolveOAuthLoginConfig('github', store);
    expect(config?.clientId).toBe('cfg-cid');
    expect(config?.clientSecret).toBe('cfg-secret');
    expect(config?.redirectUri).toBe('http://localhost/cb2');
    expect(config?.scopes).toEqual(['read:user', 'repo']);
  });
});
