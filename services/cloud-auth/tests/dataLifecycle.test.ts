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
  app: ReturnType<typeof setup>['app'],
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
  return {
    cookie: cookieFrom(response),
    body: (await response.json()) as any,
  };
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

describe('data lifecycle', () => {
  it('exports account data without secrets and deletes an owned tenant after confirmation', async () => {
    const { core, app } = setup();
    const alice = await register(app, 'alice@example.test');
    const aliceToken = await accessToken(app, alice.cookie);
    const tenantId = alice.body.tenant.id as string;

    const exported = await app.handle(
      new Request('https://auth.test/v1/me/export', {
        headers: { authorization: `Bearer ${aliceToken}` },
      })
    );
    expect(exported.status).toBe(200);
    const exportBody = (await exported.json()) as any;
    expect(exportBody.user.email).toBe('alice@example.test');
    expect(exportBody.memberships).toHaveLength(1);
    expect(exportBody.passkeys).toEqual([]);
    const serialized = JSON.stringify(exportBody);
    expect(serialized).not.toContain('passwordHash');
    expect(serialized).not.toContain('tokenHash');

    const wrongConfirm = await app.handle(
      new Request(`https://auth.test/v1/tenants/${tenantId}`, {
        method: 'DELETE',
        headers: {
          authorization: `Bearer ${aliceToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ confirm_name: 'Wrong' }),
      })
    );
    expect(wrongConfirm.status).toBe(400);

    const bob = await register(app, 'bob@example.test');
    const bobToken = await accessToken(app, bob.cookie);
    const crossTenant = await app.handle(
      new Request(`https://auth.test/v1/tenants/${tenantId}`, {
        method: 'DELETE',
        headers: {
          authorization: `Bearer ${bobToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ confirm_name: 'Personal' }),
      })
    );
    expect(crossTenant.status).toBe(403);

    const deleted = await app.handle(
      new Request(`https://auth.test/v1/tenants/${tenantId}`, {
        method: 'DELETE',
        headers: {
          authorization: `Bearer ${aliceToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ confirm_name: 'Personal' }),
      })
    );
    expect(deleted.status).toBe(200);

    const after = await app.handle(
      new Request('https://auth.test/v1/tenants', {
        headers: { authorization: `Bearer ${aliceToken}` },
      })
    );
    expect(after.status).toBe(401);
    expect(core.store.findTenantById(tenantId)).toBeNull();
  });
});
