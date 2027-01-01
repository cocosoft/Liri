import { describe, expect, it } from 'bun:test';
import {
  CloudAuthClient,
  MemoryTokenStore,
} from '../src';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function paramsOf(init?: RequestInit): URLSearchParams {
  return new URLSearchParams(String(init?.body ?? ''));
}

describe('CloudAuthClient', () => {
  it('builds PKCE login URLs, exchanges codes and refreshes once for concurrent callers', async () => {
    let now = 1_800_000_000_000;
    const calls: Array<{ url: string; params: URLSearchParams }> = [];
    let refreshCount = 0;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const params = paramsOf(init);
      calls.push({ url, params });
      if (url.endsWith('/oauth/token')) {
        if (params.get('grant_type') === 'authorization_code') {
          return jsonResponse({
            access_token: 'access-1',
            refresh_token: 'refresh-1',
            token_type: 'Bearer',
            expires_in: 600,
            scope: 'cloud.api',
          });
        }
        if (params.get('grant_type') === 'refresh_token') {
          refreshCount += 1;
          await Promise.resolve();
          return jsonResponse({
            access_token: 'access-2',
            refresh_token: 'refresh-2',
            token_type: 'Bearer',
            expires_in: 600,
          });
        }
      }
      if (url.endsWith('/oauth/tenant/switch')) {
        return jsonResponse({
          access_token: 'access-3',
          refresh_token: 'refresh-3',
          token_type: 'Bearer',
          expires_in: 600,
          tenant_id: 'tenant-3',
        });
      }
      return jsonResponse({ error: 'unexpected' }, 400);
    }) as typeof fetch;

    const store = new MemoryTokenStore();
    const client = new CloudAuthClient({
      issuer: 'https://auth.test/',
      clientId: 'liri-desktop',
      redirectUri: 'http://127.0.0.1:43210/callback',
      now: () => now,
      fetchImpl,
      tokenStore: store,
    });

    const login = client.createLoginRequest();
    const url = new URL(login.url);
    expect(url.origin).toBe('https://auth.test');
    expect(url.pathname).toBe('/oauth/authorize');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe('liri-desktop');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).not.toBeNull();
    expect(url.searchParams.get('state')).toBe(login.state);
    expect(url.searchParams.get('nonce')).toBe(login.nonce);

    await client.exchangeAuthorizationCode({
      code: 'auth-code',
      codeVerifier: login.codeVerifier,
    });
    const initialTokens = await client.getTokens();
    expect(initialTokens?.accessToken).toBe('access-1');
    expect(initialTokens?.refreshToken).toBe('refresh-1');
    expect(await client.getAccessToken()).toBe('access-1');
    expect(await client.getAuthState()).toBe('authenticated');

    now += 580_000;
    const [first, second] = await Promise.all([
      client.getAccessToken(),
      client.getAccessToken(),
    ]);
    expect(first).toBe('access-2');
    expect(second).toBe('access-2');
    expect(refreshCount).toBe(1);
    expect((await client.getTokens())?.refreshToken).toBe('refresh-2');
    const refreshCall = calls.find(
      (call) =>
        call.url.endsWith('/oauth/token') &&
        call.params.get('grant_type') === 'refresh_token'
    );
    expect(refreshCall?.params.get('refresh_token')).toBe('refresh-1');

    const switched = await client.switchTenant('tenant-3');
    expect(switched.tenantId).toBe('tenant-3');
    expect(switched.accessToken).toBe('access-3');
    const switchCall = calls.find((call) =>
      call.url.endsWith('/oauth/tenant/switch')
    );
    expect(switchCall?.params.get('tenant_id')).toBe('tenant-3');
    expect(switchCall?.params.get('refresh_token')).toBe('refresh-2');
  });

  it('handles device authorization polling with pending and slow_down responses', async () => {
    let now = 1_800_000_000_000;
    const sleeps: number[] = [];
    const tokenResponses: unknown[] = [
      {
        error: 'authorization_pending',
        error_description: 'Authorization pending',
      },
      { error: 'slow_down', error_description: 'Polling too frequently' },
      {
        access_token: 'device-access',
        refresh_token: 'device-refresh',
        token_type: 'Bearer',
        expires_in: 600,
      },
    ];
    let tokenIndex = 0;
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/oauth/device_authorization')) {
        return jsonResponse({
          device_code: 'device-code-1',
          user_code: 'ABCD-EFGH',
          verification_uri: 'https://auth.test/device',
          verification_uri_complete: 'https://auth.test/device?user_code=ABCD-EFGH',
          expires_in: 600,
          interval: 5,
        });
      }
      if (url.endsWith('/oauth/token')) {
        const payload = tokenResponses[tokenIndex];
        tokenIndex += 1;
        if (
          payload &&
          typeof payload === 'object' &&
          'error' in payload
        ) {
          return jsonResponse(payload, 400);
        }
        return jsonResponse(payload);
      }
      return jsonResponse({ error: 'unexpected' }, 400);
    }) as typeof fetch;
    const client = new CloudAuthClient({
      issuer: 'https://auth.test',
      clientId: 'liri-cli',
      now: () => now,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
      fetchImpl,
    });
    const authorization = await client.startDeviceAuthorization();
    expect(authorization.userCode).toBe('ABCD-EFGH');
    expect(authorization.verificationUriComplete).toContain('ABCD-EFGH');
    const tokens = await client.pollDeviceToken({
      deviceCode: authorization.deviceCode,
      intervalSeconds: authorization.interval,
    });
    expect(sleeps).toEqual([5_000, 10_000]);
    expect(tokenIndex).toBe(3);
    expect(tokens.accessToken).toBe('device-access');
    expect((await client.getTokens())?.refreshToken).toBe('device-refresh');
  });
});
