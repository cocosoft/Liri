/**
 * OAuthProviderStore env scopes 引用隔离回归（issue #1621）
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOAuthProviderStore } from '@openliri/infra/oauth/OAuthProviderStore';

const originalClientId = process.env['OAUTH_GITHUB_CLIENT_ID'];
const dirs: string[] = [];

afterEach(() => {
  if (originalClientId === undefined) {
    delete process.env['OAUTH_GITHUB_CLIENT_ID'];
  } else {
    process.env['OAUTH_GITHUB_CLIENT_ID'] = originalClientId;
  }
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // 忽略清理失败
    }
  }
});

describe('OAuthProviderStore env scopes 引用隔离（issue #1621）', () => {
  it('修改 listProviders/resolveProvider 返回 scopes 不污染默认环境配置', () => {
    process.env['OAUTH_GITHUB_CLIENT_ID'] = 'env-cid';
    const dir = mkdtempSync(join(tmpdir(), 'liri-provider-scopes-'));
    dirs.push(dir);
    const store = createOAuthProviderStore(join(dir, 'providers.json'));

    const listed = store.listProviders().find((p) => p.id === 'github');
    expect(listed?.scopes).toEqual(['user:email', 'repo']);
    listed!.scopes!.push('admin');
    expect(
      store.listProviders().find((p) => p.id === 'github')?.scopes
    ).toEqual(['user:email', 'repo']);

    const resolved = store.resolveProvider('github');
    expect(resolved?.scopes).toEqual(['user:email', 'repo']);
    resolved!.scopes!.push('repo-admin');
    expect(store.resolveProvider('github')?.scopes).toEqual([
      'user:email',
      'repo',
    ]);
  });
});
