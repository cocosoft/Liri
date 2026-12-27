/**
 * AuthorizationCodeFlow 安全参数保护回归（issue #202）
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  AuthorizationCodeFlow,
  generateCodeChallenge,
} from '@openliri/infra/oauth';

function makeFlow(): AuthorizationCodeFlow {
  return new AuthorizationCodeFlow({
    authorizeUrl: 'https://provider.test/authorize',
    tokenUrl: 'https://provider.test/token',
    profileUrl: 'https://provider.test/user',
    clientId: 'cid',
    scopes: ['read'],
    redirectUri: 'http://localhost/cb',
  });
}

describe('AuthorizationCodeFlow 安全参数保护（issue #202）', () => {
  it('additionalParams 不能覆盖 PKCE/state/redirect_uri 等保留参数', () => {
    const flow = makeFlow();
    const result = flow.getAuthorizationUrl({
      additionalParams: {
        state: 'evil',
        code_challenge: 'evil-challenge',
        code_challenge_method: 'plain',
        redirect_uri: 'https://evil.test/cb',
        client_id: 'evil-client',
        response_type: 'token',
        scope: 'admin',
        prompt: 'consent',
        login_hint: 'user@example.test',
      },
    });
    const url = new URL(result.authorizeUrl);

    expect(url.searchParams.get('state')).toBe(result.state);
    expect(url.searchParams.get('code_challenge')).toBe(
      generateCodeChallenge(result.codeVerifier)
    );
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('redirect_uri')).toBe('http://localhost/cb');
    expect(url.searchParams.get('client_id')).toBe('cid');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('scope')).toBe('read');
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.get('login_hint')).toBe('user@example.test');
  });

  it('verifyState 匹配通过、不匹配/长度不同抛错且使用恒定时间比较', () => {
    const flow = makeFlow();
    expect(() => flow.verifyState('state-abc', 'state-abc')).not.toThrow();
    expect(() => flow.verifyState('state-abc', 'state-abd')).toThrow();
    expect(() => flow.verifyState('short', 'much-longer-state')).toThrow();

    const src = readFileSync(
      new URL(
        '../../../packages/infra/src/oauth/flows/AuthorizationCodeFlow.ts',
        import.meta.url
      ),
      'utf8'
    );
    expect(src).toContain('timingSafeEqual');
  });
});
