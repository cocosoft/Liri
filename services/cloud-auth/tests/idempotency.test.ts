import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { pkceChallengeS256 } from '../src/crypto';
import { createHttpApp } from '../src/httpApp';

function setup() {
  const core = new CloudAuth({
    dbPath: ':memory:',
    config: {
      issuer: 'https://auth.test',
      exposeInvitationToken: true,
    },
  });
  const app = createHttpApp(core);
  return { core, app };
}

function cookieFrom(response: Response): string {
  return (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

async function register(
  app: ReturnType<typeof setup>['app'],
  email = 'alice@example.test'
): Promise<{ cookie: string; body: any; csrf: string }> {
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
  const body = (await response.json()) as any;
  return { cookie: cookieFrom(response), body, csrf: body.csrfToken };
}

async function accessToken(
  app: ReturnType<typeof setup>['app'],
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

describe('Idempotency-Key', () => {
  it('replays identical tenant creation and rejects mismatched payloads', async () => {
    const { app } = setup();
    const alice = await register(app);
    const token = await accessToken(app, alice.cookie);
    const headers = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'idempotency-key': 'tenant-create-1',
    };
    const first = await app.handle(
      new Request('https://auth.test/v1/tenants', {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'Acme' }),
      })
    );
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as any;

    const second = await app.handle(
      new Request('https://auth.test/v1/tenants', {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'Acme' }),
      })
    );
    expect(second.status).toBe(201);
    expect(second.headers.get('idempotent-replayed')).toBe('true');
    const secondBody = (await second.json()) as any;
    expect(secondBody.tenant.id).toBe(firstBody.tenant.id);

    const conflict = await app.handle(
      new Request('https://auth.test/v1/tenants', {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'Different' }),
      })
    );
    expect(conflict.status).toBe(409);
    expect(((await conflict.json()) as any).error.code).toBe(
      'IDEMPOTENCY_CONFLICT'
    );
  });

  it('replays invitation creation without duplicating invitations', async () => {
    const { app } = setup();
    const alice = await register(app);
    const token = await accessToken(app, alice.cookie);
    const headers = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'idempotency-key': 'invite-1',
    };
    const path = `/v1/tenants/${alice.body.tenant.id}/invitations`;
    const payload = JSON.stringify({
      email: 'bob@example.test',
      role: 'member',
    });
    const first = await app.handle(
      new Request(`https://auth.test${path}`, {
        method: 'POST',
        headers,
        body: payload,
      })
    );
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as any;
    const second = await app.handle(
      new Request(`https://auth.test${path}`, {
        method: 'POST',
        headers,
        body: payload,
      })
    );
    expect(second.status).toBe(201);
    expect(second.headers.get('idempotent-replayed')).toBe('true');
    const secondBody = (await second.json()) as any;
    expect(secondBody.invitation.id).toBe(firstBody.invitation.id);
    expect(secondBody.token).toBe(firstBody.token);
  });
});
