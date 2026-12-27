/**
 * EnhancedOAuthClient 构造 config/metadata 入参隔离回归（issue #1648）
 */
import { describe, expect, it } from 'bun:test';
import type { OAuthServerMetadata } from '@openliri/infra/oauth';
import { createEnhancedOAuthClient } from '@openliri/infra/oauth/services/EnhancedOAuthClient';

describe('EnhancedOAuthClient config 入参隔离（issue #1648）', () => {
  it('修改构造 config/metadata 不影响授权 URL 与内部 metadata', async () => {
    const metadata = {
      issuer: 'https://issuer.test',
      authorizationEndpoint: 'https://issuer.test/authorize',
      tokenEndpoint: 'https://issuer.test/token',
      responseTypesSupported: ['code'],
      scopesSupported: ['openid'],
    } as OAuthServerMetadata;
    const config = {
      issuer: 'https://issuer.test',
      clientId: 'cid',
      clientSecret: 'sec',
      redirectUri: 'https://app.test/callback',
      scopes: ['read'],
      metadata,
    };
    const client = createEnhancedOAuthClient(config);
    await client.initialize();

    config.clientId = 'evil-client';
    config.clientSecret = 'evil-secret';
    config.redirectUri = 'https://evil.test/cb';
    config.scopes.push('admin');
    metadata.tokenEndpoint = 'https://evil.test/token';

    const url = new URL(
      client.getAuthorizationUrl({ state: 's', codeChallenge: 'c' })
    );
    expect(url.searchParams.get('client_id')).toBe('cid');
    expect(url.searchParams.get('redirect_uri')).toBe(
      'https://app.test/callback'
    );
    expect(url.searchParams.get('scope')).toBe('read');
    expect(client.getMetadata()?.tokenEndpoint).toBe(
      'https://issuer.test/token'
    );
  });
});
