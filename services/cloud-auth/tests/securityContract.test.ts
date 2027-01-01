import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { pkceChallengeS256 } from '../src/crypto';
import { createHttpApp } from '../src/httpApp';

function setup(config: Record<string, unknown> = {}) {
  let now = 1_800_000_000_000;
  const core = new CloudAuth({
    dbPath: ':memory:',
    now: () => now,
    config: { issuer: 'https://auth.test', ...config },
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
  return {
    cookie: cookieFrom(response),
    body: (await response.json()) as any,
  };
}

function authorizeParams(scope = 'openid profile offline_access cloud.api') {
  const verifier = 'a'.repeat(43);
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: 'liri-desktop',
    redirect_uri: 'http://127.0.0.1:43210/callback',
    scope,
    state: 'state-1',
    nonce: 'nonce-1',
    code_challenge: pkceChallengeS256(verifier),
    code_challenge_method: 'S256',
  });
  return { verifier, params };
}

async function exchange(
  app: ReturnType<typeof setup>['app'],
  code: string,
  verifier: string,
  redirectUri = 'http://127.0.0.1:43210/callback'
) {
  const response = await app.handle(
    new Request('https://auth.test/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: 'liri-desktop',
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    })
  );
  expect(response.status).toBe(200);
  return (await response.json()) as any;
}

describe('Phase 1 review contract fixes', () => {
  it('redirects unauthenticated /oauth/authorize to /login and returns to the authorize flow', async () => {
    const { app } = setup();
    await register(app);
    const { params, verifier } = authorizeParams();
    const authorizePath = `/oauth/authorize?${params.toString()}`;

    const unauthenticated = await app.handle(
      new Request(`https://auth.test${authorizePath}`)
    );
    expect(unauthenticated.status).toBe(302);
    const loginLocation = unauthenticated.headers.get('location') ?? '';
    expect(loginLocation.startsWith('/login?return_to=')).toBe(true);
    const returnTo = new URL(loginLocation, 'https://auth.test').searchParams.get(
      'return_to'
    );
    expect(returnTo).toBe(authorizePath);

    const form = await app.handle(
      new Request(
        `https://auth.test/login?return_to=${encodeURIComponent(returnTo ?? '')}`
      )
    );
    expect(form.status).toBe(200);
    const html = await form.text();
    const csrf = /name="csrf_token" value="([^"]+)"/.exec(html)?.[1] ?? '';
    const csrfCookie = cookieFrom(form);
    expect(csrfCookie.startsWith('liri_login_csrf=')).toBe(true);

    const loginPost = await app.handle(
      new Request('https://auth.test/login', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          cookie: csrfCookie,
        },
        body: new URLSearchParams({
          email: 'alice@example.test',
          password: 'correct-password',
          csrf_token: csrf,
          return_to: returnTo ?? '',
        }).toString(),
      })
    );
    expect(loginPost.status).toBe(303);
    expect(loginPost.headers.get('location')).toBe(authorizePath);
    const sessionCookie = cookieFrom(loginPost);
    expect(sessionCookie.startsWith('liri_web_session=')).toBe(true);

    const authorized = await app.handle(
      new Request(`https://auth.test${authorizePath}`, {
        headers: { cookie: sessionCookie },
      })
    );
    expect(authorized.status).toBe(302);
    const callback = new URL(authorized.headers.get('location') ?? '');
    expect(callback.searchParams.get('code')).toBeDefined();
    expect(callback.searchParams.get('state')).toBe('state-1');

    const exchanged = await exchange(
      app,
      callback.searchParams.get('code') ?? '',
      verifier
    );
    expect(exchanged.access_token.split('.')).toHaveLength(3);
  });

  it('uses the rightmost trusted XFF hop and passes direct peer IP for rate-limit keys', async () => {
    const trusted = setup({
      trustProxy: true,
      trustedProxyHops: 1,
      rateLimits: { registerMax: 1, windowSeconds: 60 },
    });
    const first = await trusted.app.handle(
      new Request('https://auth.test/v1/auth/register', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '1.2.3.4, 203.0.113.10',
        },
        body: JSON.stringify({
          email: 'one@example.test',
          password: 'correct-password',
          name: 'One',
        }),
      })
    );
    expect(first.status).toBe(201);
    const spoofedSecond = await trusted.app.handle(
      new Request('https://auth.test/v1/auth/register', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '1.2.3.5, 203.0.113.10',
        },
        body: JSON.stringify({
          email: 'two@example.test',
          password: 'correct-password',
          name: 'Two',
        }),
      })
    );
    expect(spoofedSecond.status).toBe(429);

    const direct = setup({
      trustProxy: false,
      rateLimits: { registerMax: 1, windowSeconds: 60 },
    });
    const directFirst = await direct.app.handle(
      new Request('https://auth.test/v1/auth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'direct1@example.test',
          password: 'correct-password',
          name: 'Direct One',
        }),
      }),
      '198.51.100.1'
    );
    expect(directFirst.status).toBe(201);
    const directSecond = await direct.app.handle(
      new Request('https://auth.test/v1/auth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'direct2@example.test',
          password: 'correct-password',
          name: 'Direct Two',
        }),
      }),
      '198.51.100.2'
    );
    expect(directSecond.status).toBe(201);
  });

  it('requires cloud.api scope on bearer API calls', async () => {
    const { app } = setup();
    const { cookie } = await register(app);
    const { params, verifier } = authorizeParams('openid profile offline_access');
    const authorize = await app.handle(
      new Request(`https://auth.test/oauth/authorize?${params.toString()}`, {
        headers: { cookie },
      })
    );
    expect(authorize.status).toBe(302);
    const code = new URL(authorize.headers.get('location') ?? '').searchParams.get(
      'code'
    );
    const tokens = await exchange(app, code ?? '', verifier);
    const me = await app.handle(
      new Request('https://auth.test/v1/me', {
        headers: { authorization: `Bearer ${tokens.access_token}` },
      })
    );
    expect(me.status).toBe(403);
    const body = (await me.json()) as any;
    expect(body.error.code).toBe('FORBIDDEN');
  });

  it('maps OAuth endpoint errors to RFC-style error codes', async () => {
    const { app } = setup();
    const missingGrant = await app.handle(
      new Request('https://auth.test/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'client_id=liri-desktop',
      })
    );
    expect(missingGrant.status).toBe(400);
    expect(((await missingGrant.json()) as any).error).toBe('invalid_request');

    const unknownClient = await app.handle(
      new Request('https://auth.test/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: 'x',
          client_id: 'unknown-client',
          redirect_uri: 'http://127.0.0.1:43210/callback',
          code_verifier: 'a'.repeat(43),
        }).toString(),
      })
    );
    expect(unknownClient.status).toBe(400);
    expect(((await unknownClient.json()) as any).error).toBe('invalid_client');

    const { cookie } = await register(app);
    const { params } = authorizeParams();
    params.delete('nonce');
    const noNonce = await app.handle(
      new Request(`https://auth.test/oauth/authorize?${params.toString()}`, {
        headers: { cookie },
      })
    );
    expect(noNonce.status).toBe(400);
    expect(((await noNonce.json()) as any).error).toBe('invalid_request');
  });
});
