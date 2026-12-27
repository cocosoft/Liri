/**
 * AuthorizationCodeFlow 构造 config 引用隔离回归（issue #1666）
 */
import { describe, expect, it } from 'bun:test';
import { AuthorizationCodeFlow } from '@openliri/infra/oauth/flows/AuthorizationCodeFlow';

describe('AuthorizationCodeFlow config 引用隔离（issue #1666）', () => {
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
    const flow = new AuthorizationCodeFlow(config);
    config.authorizeUrl = 'https://evil.test/authorize';
    config.clientId = 'evil';
    config.redirectUri = 'https://evil.test/cb';
    config.scopes.push('admin');

    const { authorizeUrl } = flow.getAuthorizationUrl({ state: 's' });
    const url = new URL(authorizeUrl);
    expect(url.hostname).toBe('auth.test');
    expect(url.searchParams.get('client_id')).toBe('cid');
    expect(url.searchParams.get('redirect_uri')).toBe(
      'https://app.test/cb'
    );
    expect(url.searchParams.get('scope')).toBe('read');
  });
});
