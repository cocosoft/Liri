import { describe, expect, it } from 'bun:test';
import {
  CloudApiClient,
  CloudApiError,
  CloudAuthClient,
  MemoryTokenStore,
} from '../src';

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('CloudApiClient', () => {
  it('refreshes once on 401 and retries, then maps API error envelopes', async () => {
    const now = 1_800_000_000_000;
    const store = new MemoryTokenStore();
    await store.save('cloud-account:liri-desktop', {
      accessToken: 'old-access',
      refreshToken: 'old-refresh',
      tokenType: 'Bearer',
      expiresAt: now + 600_000,
      scope: 'cloud.api',
    });
    const apiAuthHeaders: string[] = [];
    let refreshCalls = 0;
    const fetchImpl = (async (
      input: string | URL | Request,
      init?: RequestInit
    ) => {
      const url = String(input);
      if (url.endsWith('/oauth/token')) {
        refreshCalls += 1;
        return jsonResponse({
          access_token: 'new-access',
          refresh_token: 'new-refresh',
          token_type: 'Bearer',
          expires_in: 600,
        });
      }
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (url.endsWith('/v1/tenants')) {
        apiAuthHeaders.push(headers.authorization);
        if (headers.authorization === 'Bearer old-access') {
          return jsonResponse(
            { error: { code: 'UNAUTHENTICATED', message: 'expired' } },
            401,
            { 'x-request-id': 'req-1' }
          );
        }
        return jsonResponse({ tenants: [], nextCursor: null });
      }
      if (url.endsWith('/v1/forbidden')) {
        return jsonResponse(
          { error: { code: 'FORBIDDEN', message: 'Insufficient role' } },
          403,
          { 'x-request-id': 'req-2' }
        );
      }
      return jsonResponse({ error: 'unexpected' }, 404);
    }) as typeof fetch;

    const auth = new CloudAuthClient({
      issuer: 'https://auth.test',
      clientId: 'liri-desktop',
      now: () => now,
      tokenStore: store,
      fetchImpl,
    });
    const api = new CloudApiClient(auth, {
      baseUrl: 'https://api.test/',
      fetchImpl,
    });
    const result = await api.request<{ tenants: unknown[] }>('/v1/tenants');
    expect(result.tenants).toEqual([]);
    expect(apiAuthHeaders).toEqual([
      'Bearer old-access',
      'Bearer new-access',
    ]);
    expect(refreshCalls).toBe(1);
    expect((await auth.getTokens())?.refreshToken).toBe('new-refresh');

    let captured: unknown;
    try {
      await api.request('/v1/forbidden');
    } catch (error) {
      captured = error;
    }
    expect(captured).toBeInstanceOf(CloudApiError);
    const apiError = captured as CloudApiError;
    expect(apiError.code).toBe('FORBIDDEN');
    expect(apiError.status).toBe(403);
    expect(apiError.requestId).toBe('req-2');
  });
});
