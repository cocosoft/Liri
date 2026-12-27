/**
 * EnhancedOAuthClient.getMetadata 引用隔离回归（issue #1641）
 */
import { describe, expect, it } from 'bun:test';
import type { OAuthServerMetadata } from '@openliri/infra/oauth';
import { createEnhancedOAuthClient } from '@openliri/infra/oauth/services/EnhancedOAuthClient';

describe('EnhancedOAuthClient.getMetadata 引用隔离（issue #1641）', () => {
  it('修改 getMetadata 返回值不影响内部 metadata 端点与数组', () => {
    const client = createEnhancedOAuthClient({
      issuer: 'https://issuer.test',
      clientId: 'cid',
      clientSecret: 'sec',
      redirectUri: 'https://app.test/callback',
    });
    expect(client.getMetadata()).toBeNull();

    const metadata = {
      issuer: 'https://issuer.test',
      authorizationEndpoint: 'https://issuer.test/authorize',
      tokenEndpoint: 'https://issuer.test/token',
      userinfoEndpoint: 'https://issuer.test/userinfo',
      revocationEndpoint: 'https://issuer.test/revoke',
      responseTypesSupported: ['code'],
      scopesSupported: ['openid', 'email'],
      responseModesSupported: ['query'],
      grantTypesSupported: ['authorization_code'],
      tokenEndpointAuthMethodsSupported: ['client_secret_basic'],
      codeChallengeMethodsSupported: ['S256'],
    } as OAuthServerMetadata;
    (client as unknown as { metadata: OAuthServerMetadata | null }).metadata =
      metadata;

    const md = client.getMetadata();
    expect(md?.tokenEndpoint).toBe('https://issuer.test/token');
    md!.tokenEndpoint = 'https://evil.test/token';
    md!.revocationEndpoint = 'https://evil.test/revoke';
    md!.scopesSupported?.push('admin');
    md!.responseTypesSupported?.push('token');

    const again = client.getMetadata();
    expect(again?.tokenEndpoint).toBe('https://issuer.test/token');
    expect(again?.revocationEndpoint).toBe('https://issuer.test/revoke');
    expect(again?.scopesSupported).toEqual(['openid', 'email']);
    expect(again?.responseTypesSupported).toEqual(['code']);
  });
});
