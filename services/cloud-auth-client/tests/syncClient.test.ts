import { describe, expect, it } from 'bun:test';
import {
  CloudApiClient,
  CloudAuthClient,
  CloudSyncClient,
  MemoryTokenStore,
} from '../src';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function createSyncClient(fetchImpl: typeof fetch) {
  const now = 1_800_000_000_000;
  const store = new MemoryTokenStore();
  await store.save('cloud-account:liri-desktop', {
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    tokenType: 'Bearer',
    expiresAt: now + 600_000,
    scope: 'cloud.api',
  });
  const auth = new CloudAuthClient({
    issuer: 'https://auth.test',
    clientId: 'liri-desktop',
    now: () => now,
    tokenStore: store,
    fetchImpl,
  });
  const api = new CloudApiClient(auth, {
    baseUrl: 'https://api.test',
    fetchImpl,
  });
  return new CloudSyncClient(api);
}

describe('CloudSyncClient', () => {
  it('requires explicit confirmation and uploads only redacted preview content', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init: init ?? {} });
      if (url.endsWith('/v1/sessions')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as any;
        return jsonResponse(
          {
            session: {
              id: 'cloud_session_1',
              title: body.title,
              content: body.content,
              version: 1,
            },
          },
          201
        );
      }
      return jsonResponse({ deleted: true });
    }) as typeof fetch;
    const sync = await createSyncClient(fetchImpl);
    await expect(
      sync.uploadSession(
        {
          title: 'Upload',
          content: { token: 'secret-token' },
        },
        { confirm: false }
      )
    ).rejects.toThrow('explicit_confirmation_required');
    expect(calls).toHaveLength(0);

    const result = await sync.uploadSession(
      {
        title: 'Upload',
        content: {
          text: 'hello',
          token: 'secret-token',
          path: 'C:\\Users\\alice\\notes.md',
        },
        idempotencyKey: 'upload-1',
      },
      { confirm: true }
    );
    expect(result.preview.totalRedactions).toBeGreaterThanOrEqual(2);
    expect(calls).toHaveLength(1);
    const body = JSON.parse(String(calls[0]?.init.body)) as any;
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('secret-token');
    expect(serialized).not.toContain('alice');
    expect(serialized).toContain('hello');
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers['idempotency-key']).toBe('upload-1');
    expect(result.session.id).toBe('cloud_session_1');
  });

  it('requires version when updating and confirmation when withdrawing', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url.endsWith('/v1/sessions/cloud_session_1')) {
        return jsonResponse({ session: { id: 'cloud_session_1' } });
      }
      return jsonResponse({});
    }) as typeof fetch;
    const sync = await createSyncClient(fetchImpl);
    await expect(
      sync.uploadSession(
        {
          title: 'Update',
          content: {},
          sessionId: 'cloud_session_1',
        },
        { confirm: true }
      )
    ).rejects.toThrow('version_required');
    await expect(
      sync.withdrawSession('cloud_session_1', { confirm: false })
    ).rejects.toThrow('explicit_confirmation_required');
    await sync.uploadSession(
      {
        title: 'Update',
        content: { text: 'v2' },
        sessionId: 'cloud_session_1',
        version: 1,
      },
      { confirm: true }
    );
    await sync.withdrawSession('cloud_session_1', { confirm: true });
    expect(calls).toEqual([
      'PATCH https://api.test/v1/sessions/cloud_session_1',
      'DELETE https://api.test/v1/sessions/cloud_session_1',
    ]);
  });
});
