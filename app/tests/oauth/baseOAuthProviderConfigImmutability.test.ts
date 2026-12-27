/**
 * BaseOAuthProvider config 与 scopes 引用隔离回归（issue #1661）
 */
import { describe, expect, it } from 'bun:test';
import { createGitHubOAuthProvider } from '@openliri/infra/oauth';

describe('BaseOAuthProvider config/scopes 引用隔离（issue #1661）', () => {
  it('修改构造 scopes 入参与公开 config 不影响 Provider 内部配置', () => {
    const scopes = ['read'];
    const provider = createGitHubOAuthProvider(
      'cid',
      'sec',
      'https://app.test/cb',
      scopes
    );
    scopes.push('admin');
    const cfg = provider.config;
    cfg.clientId = 'evil';
    cfg.scopes.push('admin');

    const url = new URL(
      provider.getAuthorizationUrl({ state: 's' })
    );
    expect(url.searchParams.get('client_id')).toBe('cid');
    expect(url.searchParams.get('scope')).toBe('read');
    expect(provider.config.clientId).toBe('cid');
    expect(provider.config.scopes).toEqual(['read']);
  });
});
