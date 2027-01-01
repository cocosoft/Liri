import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { pkceChallengeS256 } from '../src/crypto';
import { createHttpApp } from '../src/httpApp';

function cookieFrom(response: Response): string {
  return (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

async function register(
  app: ReturnType<typeof createHttpApp>,
  email: string
): Promise<{ cookie: string; body: any }> {
  const response = await app.handle(
    new Request('https://auth.test/v1/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email,
        password: 'correct-password',
        name: 'User',
      }),
    })
  );
  expect(response.status).toBe(201);
  return { cookie: cookieFrom(response), body: await response.json() };
}

async function accessToken(
  app: ReturnType<typeof createHttpApp>,
  cookie: string
): Promise<string> {
  const verifier = 'a'.repeat(43);
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: 'liri-desktop',
    redirect_uri: 'http://127.0.0.1:43210/callback',
    scope: 'openid profile offline_access cloud.api',
    state: 'state-1',
    nonce: 'nonce-1',
    code_challenge: pkceChallengeS256(verifier),
    code_challenge_method: 'S256',
  });
  const authorize = await app.handle(
    new Request(`https://auth.test/oauth/authorize?${params.toString()}`, {
      headers: { cookie },
    })
  );
  const code = new URL(
    authorize.headers.get('location') ?? ''
  ).searchParams.get('code');
  const tokenResponse = await app.handle(
    new Request('https://auth.test/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code ?? '',
        client_id: 'liri-desktop',
        redirect_uri: 'http://127.0.0.1:43210/callback',
        code_verifier: verifier,
      }).toString(),
    })
  );
  expect(tokenResponse.status).toBe(200);
  return ((await tokenResponse.json()) as any).access_token;
}

describe('session management', () => {
  it('lists sessions for the user and revokes a single session', async () => {
    const core = new CloudAuth({
      dbPath: ':memory:',
      config: { issuer: 'https://auth.test' },
    });
    const app = createHttpApp(core);
    const alice = await register(app, 'alice@example.test');
    const token = await accessToken(app, alice.cookie);
    const list = await app.handle(
      new Request('https://auth.test/v1/auth/sessions', {
        headers: { authorization: `Bearer ${token}` },
      })
    );
    expect(list.status).toBe(200);
    const sessions = ((await list.json()) as any).sessions as any[];
    expect(sessions).toHaveLength(1);
    const sessionId = sessions[0].id as string;
    expect(sessions[0].clientId).toBe('liri-desktop');

    const bob = await register(app, 'bob@example.test');
    const bobToken = await accessToken(app, bob.cookie);
    const crossRevoke = await app.handle(
      new Request(`https://auth.test/v1/auth/sessions/${sessionId}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${bobToken}` },
      })
    );
    expect(crossRevoke.status).toBe(404);

    const revoke = await app.handle(
      new Request(`https://auth.test/v1/auth/sessions/${sessionId}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${token}` },
      })
    );
    expect(revoke.status).toBe(200);
    expect(((await revoke.json()) as any).revoked).toBe(true);
    const me = await app.handle(
      new Request('https://auth.test/v1/me', {
        headers: { authorization: `Bearer ${token}` },
      })
    );
    expect(me.status).toBe(401);
  });
});
