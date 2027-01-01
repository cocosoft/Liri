import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { pkceChallengeS256 } from '../src/crypto';
import { createHttpApp } from '../src/httpApp';

function setup() {
  const core = new CloudAuth({
    dbPath: ':memory:',
    config: { issuer: 'https://auth.test', exposeInvitationToken: true },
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

function deleteAccount(
  app: ReturnType<typeof setup>['app'],
  token: string,
  body: Record<string, unknown>
): Promise<Response> {
  return app.handle(
    new Request('https://auth.test/v1/account', {
      method: 'DELETE',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    })
  );
}

describe('account deletion', () => {
  it('requires password and confirmation, deletes the user and invalidates tokens', async () => {
    const { core, app } = setup();
    const alice = await register(app, 'alice@example.test');
    const token = await accessToken(app, alice.cookie);

    const wrongConfirm = await deleteAccount(app, token, {
      password: 'correct-password',
      confirm: 'nope',
    });
    expect(wrongConfirm.status).toBe(400);

    const wrongPassword = await deleteAccount(app, token, {
      password: 'wrong-password',
      confirm: 'DELETE',
    });
    expect(wrongPassword.status).toBe(401);

    const deleted = await deleteAccount(app, token, {
      password: 'correct-password',
      confirm: 'DELETE',
    });
    expect(deleted.status).toBe(200);
    expect(core.store.findUserByEmail('alice@example.test')).toBeNull();
    expect(core.store.findTenantById(alice.body.tenant.id)).toBeNull();

    const after = await app.handle(
      new Request('https://auth.test/v1/me', {
        headers: { authorization: `Bearer ${token}` },
      })
    );
    expect(after.status).toBe(401);
    const login = await app.handle(
      new Request('https://auth.test/v1/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'alice@example.test',
          password: 'correct-password',
        }),
      })
    );
    expect(login.status).toBe(401);
  });

  it('deletes a passkey-only account with password confirmation', async () => {
    const { core, app } = setup();
    const alice = await register(app, 'alice@example.test');
    const token = await accessToken(app, alice.cookie);
    core.store.insertPasskey({
      credentialId: 'cred-only',
      userId: alice.body.user.id,
      publicKeyJwk: '{}',
      algorithm: -7,
      signCount: 0,
      transports: null,
      name: null,
      createdAt: core.now(),
      lastUsedAt: null,
    });
    const deleted = await deleteAccount(app, token, {
      password: 'correct-password',
      confirm: 'DELETE',
    });
    expect(deleted.status).toBe(200);
    expect(core.store.findUserByEmail('alice@example.test')).toBeNull();
  });

  it('blocks deletion when the user is the last owner of a shared tenant', async () => {
    const { core, app } = setup();
    const alice = await register(app, 'alice@example.test');
    const token = await accessToken(app, alice.cookie);
    const bob = await register(app, 'bob@example.test');
    const invitation = core.tenantService.inviteMember(
      alice.body.tenant.id,
      alice.body.user.id,
      'bob@example.test',
      'member'
    );
    core.tenantService.acceptInvitation(
      invitation.token,
      bob.body.user.id
    );
    const blocked = await deleteAccount(app, token, {
      password: 'correct-password',
      confirm: 'DELETE',
    });
    expect(blocked.status).toBe(409);
    expect(((await blocked.json()) as any).error.code).toBe(
      'TENANT_OWNERSHIP_CONFLICT'
    );
  });
});
