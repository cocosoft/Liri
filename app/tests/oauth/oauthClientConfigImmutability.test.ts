/**
 * OAuthClient 构造 config 引用隔离回归（issue #1660）
 */
import { describe, expect, it } from 'bun:test';
import { OAuthClient } from '@openliri/infra/oauth/services/OAuthClient';

describe('OAuthClient config 引用隔离（issue #1660）', () => {
  it('修改构造 config 不影响授权 URL 参数与 scopes', () => {
    const config = {
      authorizeUrl: 'https://auth.test/authorize',
      tokenUrl: 'https://auth.test/token',
      profileUrl: 'https://auth.test/user',
      clientId: 'cid',
      clientSecret: 'sec',
      redirectUri: 'https://app.test/cb',
      scopes: ['read'],
    };
    const client = new OAuthClient(config);
    config.clientId = 'evil';
    config.authorizeUrl = 'https://evil.test/authorize';
    config.redirectUri = 'https://evil.test/cb';
    config.scopes.push('admin');

    const url = new URL(
      client.getAuthorizationUrl({ state: 's', codeChallenge: 'c' })
    );
    expect(url.hostname).toBe('auth.test');
    expect(url.searchParams.get('client_id')).toBe('cid');
    expect(url.searchParams.get('redirect_uri')).toBe(
      'https://app.test/cb'
    );
    expect(url.searchParams.get('scope')).toBe('read');
  });
});
