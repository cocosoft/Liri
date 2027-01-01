import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { pkceChallengeS256 } from '../src/crypto';
import { createHttpApp } from '../src/httpApp';

function setup(config: Record<string, unknown> = {}) {
  const core = new CloudAuth({
    dbPath: ':memory:',
    config: { issuer: 'https://auth.test', exposeInvitationToken: true, ...config },
  });
  const app = createHttpApp(core);
  return { core, app };
}

function cookieFrom(response: Response): string {
  return (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

async function register(
  app: ReturnType<typeof setup>['app'],
  email: string,
  name = 'User'
): Promise<{ cookie: string; body: any }> {
  const response = await app.handle(
    new Request('https://auth.test/v1/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email,
        password: 'correct-password',
        name,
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
  expect(authorize.status).toBe(302);
  const code = new URL(authorize.headers.get('location') ?? '').searchParams.get(
    'code'
  );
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

describe('HTTP flows hardening', () => {
  it('serves /device approval page after login and completes device authorization', async () => {
    const { app } = setup();
    await register(app, 'alice@example.test', 'Alice');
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

    const unauthenticated = await app.handle(
      new Request('https://auth.test/device')
    );
    expect(unauthenticated.status).toBe(302);
    expect(unauthenticated.headers.get('location')).toBe(
      `/login?return_to=${encodeURIComponent('/device')}`
    );

    const loginForm = await app.handle(
      new Request(
        `https://auth.test/login?return_to=${encodeURIComponent('/device')}`
      )
    );
    expect(loginForm.status).toBe(200);
    const html = await loginForm.text();
    const loginCsrf = /name="csrf_token" value="([^"]+)"/.exec(html)?.[1] ?? '';
    const loginCsrfCookie = cookieFrom(loginForm);
    const loginPost = await app.handle(
      new Request('https://auth.test/login', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          cookie: loginCsrfCookie,
        },
        body: new URLSearchParams({
          email: 'alice@example.test',
          password: 'correct-password',
          csrf_token: loginCsrf,
          return_to: '/device',
        }).toString(),
      })
    );
    expect(loginPost.status).toBe(303);
    const sessionCookie = cookieFrom(loginPost);

    const devicePage = await app.handle(
      new Request('https://auth.test/device', {
        headers: { cookie: sessionCookie },
      })
    );
    expect(devicePage.status).toBe(200);
    const deviceHtml = await devicePage.text();
    expect(deviceHtml).toContain('name="user_code"');
    const deviceCsrf = /name="csrf_token" value="([^"]+)"/.exec(deviceHtml)?.[1] ?? '';
    const deviceCsrfCookie = cookieFrom(devicePage);

    const approve = await app.handle(
      new Request('https://auth.test/device', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          cookie: `${sessionCookie}; ${deviceCsrfCookie}`,
        },
        body: new URLSearchParams({
          user_code: startedBody.user_code,
          csrf_token: deviceCsrf,
          action: 'approve',
        }).toString(),
      })
    );
    expect(approve.status).toBe(200);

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
    expect(((await tokenResponse.json()) as any).access_token).toBeDefined();
  });

  it('requires CSRF for cookie-auth API mutations and supports invitation revocation over HTTP', async () => {
    const { app } = setup();
    const alice = await register(app, 'alice@example.test', 'Alice');
    const token = await accessToken(app, alice.cookie);

    const started = await app.handle(
      new Request('https://auth.test/oauth/device_authorization', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: 'liri-cli',
          scope: 'openid cloud.api',
        }).toString(),
      })
    );
    const startedBody = (await started.json()) as any;
    const missingCsrf = await app.handle(
      new Request('https://auth.test/v1/device/approve', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: alice.cookie,
        },
        body: JSON.stringify({ user_code: startedBody.user_code }),
      })
    );
    expect(missingCsrf.status).toBe(403);
    expect(((await missingCsrf.json()) as any).error.code).toBe('INVALID_CSRF');
    const withCsrf = await app.handle(
      new Request('https://auth.test/v1/device/approve', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: alice.cookie,
          'x-csrf-token': alice.body.csrfToken,
        },
        body: JSON.stringify({ user_code: startedBody.user_code }),
      })
    );
    expect(withCsrf.status).toBe(200);

    const invite = await app.handle(
      new Request(
        `https://auth.test/v1/tenants/${alice.body.tenant.id}/invitations`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            email: 'bob@example.test',
            role: 'member',
          }),
        }
      )
    );
    expect(invite.status).toBe(201);
    const inviteBody = (await invite.json()) as any;
    const revoke = await app.handle(
      new Request(
        `https://auth.test/v1/tenants/${alice.body.tenant.id}/invitations/${inviteBody.invitation.id}`,
        {
          method: 'DELETE',
          headers: { authorization: `Bearer ${token}` },
        }
      )
    );
    expect(revoke.status).toBe(204);

    const bob = await register(app, 'bob@example.test', 'Bob');
    const bobToken = await accessToken(app, bob.cookie);
    const accept = await app.handle(
      new Request('https://auth.test/v1/invitations/accept', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${bobToken}`,
        },
        body: JSON.stringify({ token: inviteBody.token }),
      })
    );
    expect(accept.status).toBe(400);
    expect(((await accept.json()) as any).error.code).toBe('INVALID_INVITATION');

    const logoutWithoutCsrf = await app.handle(
      new Request('https://auth.test/v1/auth/logout', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: alice.cookie,
        },
        body: '{}',
      })
    );
    expect(logoutWithoutCsrf.status).toBe(403);
    const logout = await app.handle(
      new Request('https://auth.test/v1/auth/logout', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: alice.cookie,
          'x-csrf-token': alice.body.csrfToken,
        },
        body: '{}',
      })
    );
    expect(logout.status).toBe(200);
  });

  it('honors configured CORS origins on preflight requests', async () => {
    const { app } = setup({
      allowedCorsOrigins: ['https://console.openliri.com'],
    });
    const allowed = await app.handle(
      new Request('https://auth.test/v1/me', {
        method: 'OPTIONS',
        headers: { origin: 'https://console.openliri.com' },
      })
    );
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get('access-control-allow-origin')).toBe(
      'https://console.openliri.com'
    );
    const denied = await app.handle(
      new Request('https://auth.test/v1/me', {
        method: 'OPTIONS',
        headers: { origin: 'https://evil.example' },
      })
    );
    expect(denied.status).toBe(204);
    expect(denied.headers.get('access-control-allow-origin')).toBeNull();
  });
});
