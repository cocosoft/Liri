/**
 * EnhancedOAuthClient 表单响应与请求头回归（issue #662）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { EnhancedOAuthClient } from '@openliri/infra/oauth/services/EnhancedOAuthClient';

const metadata = {
  issuer: 'https://issuer.example',
  authorizationEndpoint: 'https://issuer.example/auth',
  tokenEndpoint: 'https://issuer.example/token',
  responseTypesSupported: ['code'],
  subjectTypesSupported: ['public'],
  idTokenSigningAlgValuesSupported: ['RS256'],
  codeChallengeMethodsSupported: ['S256'],
} as never;

let originalFetch: typeof fetch;
let responseBody = '';
let contentType = 'application/json';
const fetchCalls: Array<{
  url: string;
  headers?: Record<string, string>;
  body?: string;
}> = [];

function makeClient(): EnhancedOAuthClient {
  return new EnhancedOAuthClient({
    issuer: 'https://issuer.example',
    clientId: 'cid',
    clientSecret: 'sec',
    redirectUri: 'http://localhost/cb',
    metadata,
    scopes: ['read'],
  });
}

beforeEach(() => {
  originalFetch = globalThis.fetch;
  fetchCalls.length = 0;
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    fetchCalls.push({
      url: String(input),
      headers: init?.headers as Record<string, string> | undefined,
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    return new Response(responseBody, {
      status: 200,
      headers: { 'Content-Type': contentType },
    });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('EnhancedOAuthClient 表单响应与请求头（issue #662）', () => {
  it('支持 form-urlencoded 响应且请求头包含 User-Agent/Accept', async () => {
    responseBody =
      'access_token=form-at&refresh_token=form-rt&expires_in=7200&scope=read+write';
    contentType = 'application/x-www-form-urlencoded';
    const client = makeClient();
    await client.initialize();

    const token = await client.exchangeCodeForToken({
      code: 'c',
      codeVerifier: 'v',
    });
    expect(token.accessToken).toBe('form-at');
    expect(token.refreshToken).toBe('form-rt');
    expect(token.scopes).toEqual(['read', 'write']);

    const exchanged = fetchCalls[0]!;
    expect(exchanged.headers?.['User-Agent']).toBe('Liri-OAuth-Client');
    expect(exchanged.headers?.['Accept']).toBe('application/json');

    const refreshed = await client.refreshToken('form-rt');
    expect(refreshed.accessToken).toBe('form-at');
    const refreshCall = fetchCalls[1]!;
    expect(refreshCall.headers?.['User-Agent']).toBe('Liri-OAuth-Client');
    expect(refreshCall.headers?.['Accept']).toBe('application/json');
  });

  it('JSON 响应保持正常，HTML 响应仍抛 INVALID_RESPONSE 文案', async () => {
    responseBody = JSON.stringify({
      access_token: 'json-at',
      expires_in: 3600,
    });
    contentType = 'application/json';
    const client = makeClient();
    await client.initialize();
    expect(
      (await client.exchangeCodeForToken({ code: 'c', codeVerifier: 'v' }))
        .accessToken
    ).toBe('json-at');

    responseBody = '<html>oops</html>';
    contentType = 'text/html';
    await expect(client.refreshToken('rt')).rejects.toThrow(
      'Invalid JSON response'
    );
  });
});
