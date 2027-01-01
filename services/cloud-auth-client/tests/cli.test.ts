import { describe, expect, it } from 'bun:test';
import { runCli } from '../src/cli';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('cloud account CLI', () => {
  it('completes device login, prints account info and never prints tokens', async () => {
    const output: string[] = [];
    const errors: string[] = [];
    const calls: string[] = [];
    const fetchImpl = (async (
      input: string | URL | Request,
      init?: RequestInit
    ) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith('/oauth/device_authorization')) {
        return jsonResponse({
          device_code: 'device-code-cli',
          user_code: 'CLI-CODE',
          verification_uri: 'https://auth.test/device',
          expires_in: 600,
          interval: 0,
        });
      }
      if (url.endsWith('/oauth/token')) {
        const body = new URLSearchParams(String(init?.body ?? ''));
        if (body.get('grant_type')?.startsWith('urn:ietf:params:oauth:grant-type:device_code')) {
          return jsonResponse({
            access_token: 'cli-access-token',
            refresh_token: 'cli-refresh-token',
            token_type: 'Bearer',
            expires_in: 600,
          });
        }
        if (body.get('grant_type') === 'refresh_token') {
          return jsonResponse({
            access_token: 'cli-access-token-2',
            refresh_token: 'cli-refresh-token-2',
            expires_in: 600,
          });
        }
      }
      if (url.endsWith('/oauth/revoke')) {
        return jsonResponse({});
      }
      if (url.endsWith('/v1/me')) {
        return jsonResponse({
          user: { email: 'alice@example.test', name: 'Alice' },
          activeTenantId: 'tenant-1',
          memberships: [{ id: 'tenant-1' }],
        });
      }
      return jsonResponse({ error: 'unexpected' }, 404);
    }) as typeof fetch;
    const code = await runCli(
      ['--issuer', 'https://auth.test', '--client-id', 'liri-cli'],
      {
        stdout: (text) => output.push(text),
        stderr: (text) => errors.push(text),
        fetchImpl,
        now: () => 1_800_000_000_000,
        sleepImpl: async () => {},
      }
    );
    expect(code).toBe(0);
    expect(errors).toEqual([]);
    const text = output.join('');
    expect(text).toContain('CLI-CODE');
    expect(text).toContain('alice@example.test');
    expect(text).not.toContain('cli-access-token');
    expect(text).not.toContain('cli-refresh-token');
    expect(calls.some((url) => url.endsWith('/v1/me'))).toBe(true);
  });
});
