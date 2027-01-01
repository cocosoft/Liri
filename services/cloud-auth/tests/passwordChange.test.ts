import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { pkceChallengeS256 } from '../src/crypto';
import { createHttpApp } from '../src/httpApp';

function setup() {
  const core = new CloudAuth({
    dbPath: ':memory:',
    config: { issuer: 'https://auth.test' },
  });
  return { core, app: createHttpApp(core) };
}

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
        password: 'old-password',
        name: 'User',
      }),
    })
  );
  expect(response.status).toBe(201);
  return { cookie: cookieFrom(response), body: (await response.json()) as any };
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

function changePassword(
  app: ReturnType<typeof createHttpApp>,
  token: string,
  body: Record<string, unknown>
): Promise<Response> {
  return app.handle(
    new Request('https://auth.test/v1/auth/password/change', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    })
  );
}

describe('password change', () => {
  it('requires current password, updates hash and revokes all sessions', async () => {
    const { app } = setup();
    const alice = await register(app, 'alice@example.test');
    const token = await accessToken(app, alice.cookie);

    const wrong = await changePassword(app, token, {
      current_password: 'wrong-password',
      new_password: 'new-password-123',
    });
    expect(wrong.status).toBe(401);

    const tooShort = await changePassword(app, token, {
      current_password: 'old-password',
      new_password: 'short',
    });
    expect(tooShort.status).toBe(400);

    const changed = await changePassword(app, token, {
      current_password: 'old-password',
      new_password: 'new-password-123',
    });
    expect(changed.status).toBe(200);
    expect(((await changed.json()) as any).changed).toBe(true);

    const me = await app.handle(
      new Request('https://auth.test/v1/me', {
        headers: { authorization: `Bearer ${token}` },
      })
    );
    expect(me.status).toBe(401);

    const oldLogin = await app.handle(
      new Request('https://auth.test/v1/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'alice@example.test',
          password: 'old-password',
        }),
      })
    );
    expect(oldLogin.status).toBe(401);
    const newLogin = await app.handle(
      new Request('https://auth.test/v1/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'alice@example.test',
          password: 'new-password-123',
        }),
      })
    );
    expect(newLogin.status).toBe(200);
  });
});
