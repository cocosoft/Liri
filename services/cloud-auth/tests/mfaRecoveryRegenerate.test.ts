import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { pkceChallengeS256 } from '../src/crypto';
import { createHttpApp } from '../src/httpApp';
import { generateTotp } from '../src/totp';

function setup() {
  let now = 1_800_000_000_000;
  const core = new CloudAuth({
    dbPath: ':memory:',
    now: () => now,
    config: { issuer: 'https://auth.test' },
  });
  return {
    core,
    app: createHttpApp(core),
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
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
        password: 'correct-password',
        name: 'Alice',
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

function regenerate(
  app: ReturnType<typeof createHttpApp>,
  token: string,
  body: Record<string, unknown>
): Promise<Response> {
  return app.handle(
    new Request('https://auth.test/v1/auth/mfa/recovery-codes/regenerate', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    })
  );
}

describe('MFA recovery code regeneration', () => {
  it('requires password and MFA code and replaces recovery codes', async () => {
    const { core, app, now, advance } = setup();
    const alice = await register(app, 'alice@example.test');
    const token = await accessToken(app, alice.cookie);
    const enrolled = core.authService.enrollTotpMfa(alice.body.user.id);
    const confirmCode = generateTotp(enrolled.secret, now(), 30, 6);
    const confirmed = core.authService.confirmTotpMfa(
      alice.body.user.id,
      confirmCode
    );
    expect(confirmed.recoveryCodes.length).toBeGreaterThan(0);
    advance(30_000);
    const code = generateTotp(enrolled.secret, now(), 30, 6);

    const wrongPassword = await regenerate(app, token, {
      password: 'wrong-password',
      code,
    });
    expect(wrongPassword.status).toBe(401);

    const wrongCode = await regenerate(app, token, {
      password: 'correct-password',
      code: 'not-a-code',
    });
    expect(wrongCode.status).toBe(401);

    const regenerated = await regenerate(app, token, {
      password: 'correct-password',
      code,
    });
    expect(regenerated.status).toBe(200);
    const body = (await regenerated.json()) as any;
    expect(Array.isArray(body.recoveryCodes)).toBe(true);
    expect(body.recoveryCodes.length).toBe(confirmed.recoveryCodes.length);
    expect(new Set(body.recoveryCodes).size).toBe(body.recoveryCodes.length);
    expect(body.recoveryCodes).not.toEqual(confirmed.recoveryCodes);
  });
});
