import { describe, expect, it } from 'bun:test';
import { CloudAccountManager, MemoryTokenStore } from '../src';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('CloudAccountManager', () => {
  it('isolates tokens between accounts and switches the active scope', async () => {
    const now = 1_800_000_000_000;
    const store = new MemoryTokenStore();
    await store.save('cloud-account:alice', {
      accessToken: 'alice-access',
      refreshToken: 'alice-refresh',
      tokenType: 'Bearer',
      expiresAt: now + 600_000,
      scope: 'cloud.api',
    });
    await store.save('cloud-account:bob', {
      accessToken: 'bob-access',
      refreshToken: 'bob-refresh',
      tokenType: 'Bearer',
      expiresAt: now + 600_000,
      scope: 'cloud.api',
    });
    const usedTokens: string[] = [];
    const fetchImpl = (async (
      _input: string | URL | Request,
      init?: RequestInit
    ) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      usedTokens.push(headers.authorization ?? '');
      return jsonResponse({ ok: true });
    }) as typeof fetch;
    const manager = new CloudAccountManager({
      issuer: 'https://auth.test',
      clientId: 'liri-desktop',
      apiBaseUrl: 'https://api.test',
      tokenStore: store,
      fetchImpl,
      now: () => now,
    });
    manager.switchTo('alice');
    expect(manager.getActiveAccountId()).toBe('alice');
    await manager.requestApi('/v1/me');
    manager.switchTo('bob');
    await manager.requestApi('/v1/me');
    expect(usedTokens).toEqual(['Bearer alice-access', 'Bearer bob-access']);

    await manager.logoutActive();
    expect(manager.getActiveAccountId()).toBeNull();
    expect(await store.load('cloud-account:bob')).toBeNull();
    expect((await store.load('cloud-account:alice'))?.accessToken).toBe(
      'alice-access'
    );
  });

  it('cancels in-flight requests and drops late responses after account switch', async () => {
    const now = 1_800_000_000_000;
    const store = new MemoryTokenStore();
    await store.save('cloud-account:alice', {
      accessToken: 'alice-access',
      refreshToken: 'alice-refresh',
      tokenType: 'Bearer',
      expiresAt: now + 600_000,
      scope: 'cloud.api',
    });
    await store.save('cloud-account:bob', {
      accessToken: 'bob-access',
      refreshToken: 'bob-refresh',
      tokenType: 'Bearer',
      expiresAt: now + 600_000,
      scope: 'cloud.api',
    });
    let releaseSlow: ((response: Response) => void) | null = null;
    let aborted = false;
    const fetchImpl = (async (
      input: string | URL | Request,
      init?: RequestInit
    ) => {
      if (String(input).endsWith('/v1/slow')) {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
        });
        return new Promise<Response>((resolve) => {
          releaseSlow = resolve;
        });
      }
      return jsonResponse({ ok: true });
    }) as typeof fetch;
    const manager = new CloudAccountManager({
      issuer: 'https://auth.test',
      clientId: 'liri-desktop',
      apiBaseUrl: 'https://api.test',
      tokenStore: store,
      fetchImpl,
      now: () => now,
    });
    manager.switchTo('alice');
    const pending = manager.requestApi('/v1/slow');
    await new Promise((resolve) => setTimeout(resolve, 0));
    manager.switchTo('bob');
    expect(aborted).toBe(true);
    (releaseSlow as unknown as ((response: Response) => void) | null)?.(
      jsonResponse({ late: true })
    );
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    const current = await manager.requestApi<{ ok: boolean }>('/v1/me');
    expect(current.ok).toBe(true);
  });
});
