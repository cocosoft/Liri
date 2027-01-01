import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { pkceChallengeS256 } from '../src/crypto';
import { createHttpApp } from '../src/httpApp';

function setup() {
  let now = 1_800_000_000_000;
  const core = new CloudAuth({
    dbPath: ':memory:',
    now: () => now,
    config: { issuer: 'https://auth.test', exposeInvitationToken: true },
  });
  const app = createHttpApp(core);
  return {
    core,
    app,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function cookieFrom(response: Response): string {
  const raw = response.headers.get('set-cookie') ?? '';
  return raw.split(';')[0] ?? '';
}

function jsonRequest(
  app: ReturnType<typeof setup>['app'],
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<Response> {
  return app.handle(
    new Request(`https://auth.test${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  );
}

async function register(
  app: ReturnType<typeof setup>['app'],
  email: string,
  name = 'User'
): Promise<{ cookie: string; body: any }> {
  const response = await jsonRequest(app, 'POST', '/v1/auth/register', {
    email,
    password: 'correct-password',
    name,
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as any;
  const cookie = cookieFrom(response);
  expect(cookie.startsWith('liri_web_session=')).toBe(true);
  return { cookie, body };
}

async function authorizeAndExchange(
  app: ReturnType<typeof setup>['app'],
  cookie: string,
  options: { scope?: string; tenantId?: string; redirectUri?: string } = {}
): Promise<{ accessToken: string; refreshToken: string; accessBody: any }> {
  const verifier = 'a'.repeat(43);
  const redirectUri = options.redirectUri ?? 'http://127.0.0.1:43210/callback';
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: 'liri-desktop',
    redirect_uri: redirectUri,
    scope: options.scope ?? 'openid profile offline_access cloud.api',
    state: 'state-1',
    nonce: 'nonce-1',
    code_challenge: pkceChallengeS256(verifier),
    code_challenge_method: 'S256',
  });
  const authorizeResponse = await app.handle(
    new Request(`https://auth.test/oauth/authorize?${params.toString()}`, {
      headers: { cookie },
    })
  );
  expect(authorizeResponse.status).toBe(302);
  const location = authorizeResponse.headers.get('location');
  expect(location).toBeDefined();
  const redirect = new URL(location ?? '');
  expect(redirect.origin + redirect.pathname).toBe(redirectUri);
  expect(redirect.searchParams.get('state')).toBe('state-1');
  const code = redirect.searchParams.get('code');
  expect(code).toBeDefined();

  const tokenResponse = await app.handle(
    new Request('https://auth.test/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code ?? '',
        client_id: 'liri-desktop',
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    })
  );
  expect(tokenResponse.status).toBe(200);
  const accessBody = (await tokenResponse.json()) as any;
  expect(accessBody.token_type).toBe('Bearer');
  expect(accessBody.refresh_token).toBeDefined();
  return {
    accessToken: accessBody.access_token,
    refreshToken: accessBody.refresh_token,
    accessBody,
  };
}

describe('HTTP OIDC/API app', () => {
  it('exposes discovery metadata and public JWKS without private key material', async () => {
    const { app } = setup();
    const discovery = await app.handle(
      new Request('https://auth.test/.well-known/openid-configuration')
    );
    expect(discovery.status).toBe(200);
    const metadata = (await discovery.json()) as any;
    expect(metadata.issuer).toBe('https://auth.test');
    expect(metadata.token_endpoint).toBe('https://auth.test/oauth/token');
    expect(metadata.authorization_endpoint).toBe('https://auth.test/oauth/authorize');
    expect(metadata.code_challenge_methods_supported).toEqual(['S256']);
    expect(metadata.id_token_signing_alg_values_supported).toEqual(['ES256']);

    const jwks = await app.handle(new Request('https://auth.test/jwks.json'));
    expect(jwks.status).toBe(200);
    const body = (await jwks.json()) as any;
    expect(body.keys.length).toBeGreaterThan(0);
    expect(body.keys[0].alg).toBe('ES256');
    expect(body.keys[0].d).toBeUndefined();
  });

  it('runs register → authorize → token → /v1/me and tenant APIs', async () => {
    const { app } = setup();
    const { cookie, body: registered } = await register(
      app,
      'alice@example.test',
      'Alice'
    );
    expect(registered.user.email).toBe('alice@example.test');
    expect(registered.user.passwordHash).toBeUndefined();
    expect(JSON.stringify(registered)).not.toContain('correct-password');

    const { accessToken } = await authorizeAndExchange(app, cookie);
    const me = await app.handle(
      new Request('https://auth.test/v1/me', {
        headers: { authorization: `Bearer ${accessToken}` },
      })
    );
    expect(me.status).toBe(200);
    const meBody = (await me.json()) as any;
    expect(meBody.user.email).toBe('alice@example.test');
    expect(meBody.activeTenantId).toBe(registered.tenant.id);
    expect(meBody.role).toBe('owner');
    expect(JSON.stringify(meBody)).not.toContain('passwordHash');
    expect(JSON.stringify(meBody)).not.toContain(accessToken);

    const tenants = await app.handle(
      new Request('https://auth.test/v1/tenants', {
        headers: { authorization: `Bearer ${accessToken}` },
      })
    );
    expect(tenants.status).toBe(200);
    const tenantsBody = (await tenants.json()) as any;
    expect(tenantsBody.tenants).toHaveLength(1);

    const created = await jsonRequest(
      app,
      'POST',
      '/v1/tenants',
      { name: 'Second' },
      { authorization: `Bearer ${accessToken}` }
    );
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as any;
    expect(createdBody.tenant.name).toBe('Second');
  });

  it('uses OAuth error format for /oauth and envelope format for /v1', async () => {
    const { app } = setup();
    const badLogin = await jsonRequest(app, 'POST', '/v1/auth/login', {
      email: 'missing@example.test',
      password: 'wrong-password',
    });
    expect(badLogin.status).toBe(401);
    const badLoginBody = (await badLogin.json()) as any;
    expect(badLoginBody.error.code).toBe('INVALID_CREDENTIALS');
    expect(typeof badLoginBody.error.requestId).toBe('string');

    const badToken = await app.handle(
      new Request('https://auth.test/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: 'invalid-code',
          client_id: 'liri-desktop',
          redirect_uri: 'http://127.0.0.1:43210/callback',
          code_verifier: 'a'.repeat(43),
        }).toString(),
      })
    );
    expect(badToken.status).toBe(400);
    expect(badToken.headers.get('cache-control')).toBe('no-store');
    const badTokenBody = (await badToken.json()) as any;
    expect(badTokenBody.error).toBe('invalid_grant');
    expect(typeof badTokenBody.error_description).toBe('string');

    const noAuth = await app.handle(new Request('https://auth.test/v1/me'));
    expect(noAuth.status).toBe(401);
    const noAuthBody = (await noAuth.json()) as any;
    expect(noAuthBody.error.code).toBe('UNAUTHENTICATED');
    expect(typeof noAuthBody.error.requestId).toBe('string');
  });

  it('denies cross-tenant API requests and supports invitation acceptance', async () => {
    const { app } = setup();
    const alice = await register(app, 'alice@example.test', 'Alice');
    const bob = await register(app, 'bob@example.test', 'Bob');
    const aliceToken = (await authorizeAndExchange(app, alice.cookie)).accessToken;
    const bobToken = (await authorizeAndExchange(app, bob.cookie)).accessToken;

    const second = await jsonRequest(
      app,
      'POST',
      '/v1/tenants',
      { name: 'Alice Second' },
      { authorization: `Bearer ${aliceToken}` }
    );
    const secondBody = (await second.json()) as any;
    const crossTenant = await app.handle(
      new Request(
        `https://auth.test/v1/tenants/${secondBody.tenant.id}/members`,
        { headers: { authorization: `Bearer ${bobToken}` } }
      )
    );
    expect(crossTenant.status).toBe(403);
    const crossBody = (await crossTenant.json()) as any;
    expect(crossBody.error.code).toBe('TENANT_FORBIDDEN');

    const invite = await jsonRequest(
      app,
      'POST',
      `/v1/tenants/${alice.body.tenant.id}/invitations`,
      { email: 'bob@example.test', role: 'member' },
      { authorization: `Bearer ${aliceToken}` }
    );
    expect(invite.status).toBe(201);
    const inviteBody = (await invite.json()) as any;
    expect(inviteBody.token).toBeDefined();
    expect(JSON.stringify(inviteBody.invitation)).not.toContain(inviteBody.token);

    const accepted = await jsonRequest(
      app,
      'POST',
      '/v1/invitations/accept',
      { token: inviteBody.token },
      { authorization: `Bearer ${bobToken}` }
    );
    expect(accepted.status).toBe(200);
    const acceptedBody = (await accepted.json()) as any;
    expect(acceptedBody.membership.role).toBe('member');
  });

  it('supports device authorization over HTTP and keeps token responses non-cacheable', async () => {
    const { app, advance } = setup();
    const { cookie, body: registered } = await register(
      app,
      'alice@example.test',
      'Alice'
    );
    const started = await app.handle(
      new Request('https://auth.test/oauth/device_authorization', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: 'liri-cli',
          scope: 'openid offline_access cloud.api',
        }).toString(),
      })
    );
    expect(started.status).toBe(200);
    const startedBody = (await started.json()) as any;
    expect(startedBody.user_code).toBeDefined();

    const pending = await app.handle(
      new Request('https://auth.test/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: startedBody.device_code,
          client_id: 'liri-cli',
        }).toString(),
      })
    );
    expect(pending.status).toBe(400);
    expect(((await pending.json()) as any).error).toBe('authorization_pending');

    advance(6_000);
    const approved = await jsonRequest(
      app,
      'POST',
      '/v1/device/approve',
      { user_code: startedBody.user_code },
      { cookie, 'x-csrf-token': registered.csrfToken }
    );
    expect(approved.status).toBe(200);

    const tokenResponse = await app.handle(
      new Request('https://auth.test/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: startedBody.device_code,
          client_id: 'liri-cli',
        }).toString(),
      })
    );
    expect(tokenResponse.status).toBe(200);
    expect(tokenResponse.headers.get('cache-control')).toBe('no-store');
    const tokens = (await tokenResponse.json()) as any;
    expect(tokens.refresh_token).toBeDefined();
    expect(tokens.access_token.split('.')).toHaveLength(3);
  });
});
