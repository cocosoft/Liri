import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { pkceChallengeS256 } from '../src/crypto';
import type {
  EmailSender,
  EmailVerificationInput,
  InvitationEmailInput,
  PasswordResetInput,
} from '../src/email';
import { createHttpApp } from '../src/httpApp';

function setup(config: Record<string, unknown> = {}) {
  const core = new CloudAuth({
    dbPath: ':memory:',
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
  email: string,
  name = 'User'
): Promise<{ cookie: string; body: any; csrf: string }> {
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
  const body = (await response.json()) as any;
  return { cookie: cookieFrom(response), body, csrf: body.csrfToken };
}

function json(
  app: ReturnType<typeof setup>['app'],
  path: string,
  body: unknown,
  headers: Record<string, string> = {}
): Promise<Response> {
  return app.handle(
    new Request(`https://auth.test${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
  );
}

async function accessTokenFor(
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
  return ((await tokenResponse.json()) as any).access_token as string;
}

describe('email verification and password reset', () => {
  it('verifies email once and marks the user verified', async () => {
    const { core, app } = setup({ exposeEmailTokens: true });
    const alice = await register(app, 'alice@example.test', 'Alice');
    expect(alice.body.user.emailVerified).toBe(false);

    const request = await json(
      app,
      '/v1/auth/email/verification',
      {},
      { cookie: alice.cookie, 'x-csrf-token': alice.csrf }
    );
    expect(request.status).toBe(200);
    const token = ((await request.json()) as any).token;
    expect(token.length).toBeGreaterThan(20);

    const verify = await json(app, '/v1/auth/email/verify', { token });
    expect(verify.status).toBe(200);
    expect(((await verify.json()) as any).user.emailVerified).toBe(true);

    const reuse = await json(app, '/v1/auth/email/verify', { token });
    expect(reuse.status).toBe(400);
    expect(((await reuse.json()) as any).error.code).toBe('INVALID_TOKEN');

    const again = await json(
      app,
      '/v1/auth/email/verification',
      {},
      { cookie: alice.cookie, 'x-csrf-token': alice.csrf }
    );
    expect(again.status).toBe(200);
    expect(((await again.json()) as any).alreadyVerified).toBe(true);
    expect(core.store.findUserById(alice.body.user.id)?.emailVerified).toBe(true);
  });

  it('resets password, revokes existing sessions and consumes the reset token once', async () => {
    const { core, app } = setup({ exposeEmailTokens: true });
    const alice = await register(app, 'alice@example.test', 'Alice');
    const issued = core.authService.issueAuthorizationCode({
      userId: alice.body.user.id,
      clientId: 'liri-desktop',
      redirectUri: 'http://127.0.0.1:43210/callback',
      codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      scope: 'openid profile offline_access cloud.api',
      nonce: 'nonce-1',
      tenantId: alice.body.tenant.id,
    });
    const tokens = core.authService.exchangeAuthorizationCode({
      code: issued.code,
      clientId: 'liri-desktop',
      redirectUri: 'http://127.0.0.1:43210/callback',
      codeVerifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
    });

    const request = await json(app, '/v1/auth/password/reset/request', {
      email: 'alice@example.test',
    });
    expect(request.status).toBe(202);
    const token = ((await request.json()) as any).token;
    expect(token.length).toBeGreaterThan(20);

    const confirm = await json(app, '/v1/auth/password/reset/confirm', {
      token,
      new_password: 'new-correct-password',
    });
    expect(confirm.status).toBe(200);
    expect(((await confirm.json()) as any).reset).toBe(true);
    expect(() => core.authService.verifyAccessToken(tokens.access_token)).toThrow();
    expect(() =>
      core.authService.refreshToken({
        refreshToken: tokens.refresh_token ?? '',
        clientId: 'liri-desktop',
      })
    ).toThrow();

    const reuse = await json(app, '/v1/auth/password/reset/confirm', {
      token,
      new_password: 'another-password',
    });
    expect(reuse.status).toBe(400);
    expect(((await reuse.json()) as any).error.code).toBe('INVALID_TOKEN');

    expect(() =>
      core.authService.loginWithPassword('alice@example.test', 'correct-password')
    ).toThrow();
    expect(
      core.authService.loginWithPassword(
        'alice@example.test',
        'new-correct-password'
      ).email
    ).toBe('alice@example.test');

    const unknown = await json(app, '/v1/auth/password/reset/request', {
      email: 'missing@example.test',
    });
    expect(unknown.status).toBe(202);
    expect(((await unknown.json()) as any).token).toBeUndefined();
  });

  it('requires verified email for invitation acceptance when enabled', async () => {
    const { app } = setup({
      exposeEmailTokens: true,
      exposeInvitationToken: true,
      requireEmailVerification: true,
    });
    const alice = await register(app, 'alice@example.test', 'Alice');
    const bob = await register(app, 'bob@example.test', 'Bob');

    const aliceVerification = await json(
      app,
      '/v1/auth/email/verification',
      {},
      { cookie: alice.cookie, 'x-csrf-token': alice.csrf }
    );
    await json(app, '/v1/auth/email/verify', {
      token: ((await aliceVerification.json()) as any).token,
    });
    const aliceApiToken = await accessTokenFor(app, alice.cookie);

    const invite = await json(
      app,
      `/v1/tenants/${alice.body.tenant.id}/invitations`,
      { email: 'bob@example.test', role: 'member' },
      { authorization: `Bearer ${aliceApiToken}` }
    );
    expect(invite.status).toBe(201);
    const inviteToken = ((await invite.json()) as any).token;
    const bobApiToken = await accessTokenFor(app, bob.cookie);

    const denied = await json(
      app,
      '/v1/invitations/accept',
      { token: inviteToken },
      { authorization: `Bearer ${bobApiToken}` }
    );
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as any).error.code).toBe(
      'EMAIL_VERIFICATION_REQUIRED'
    );

    const bobVerification = await json(
      app,
      '/v1/auth/email/verification',
      {},
      { cookie: bob.cookie, 'x-csrf-token': bob.csrf }
    );
    await json(app, '/v1/auth/email/verify', {
      token: ((await bobVerification.json()) as any).token,
    });
    const accepted = await json(
      app,
      '/v1/invitations/accept',
      { token: inviteToken },
      { authorization: `Bearer ${bobApiToken}` }
    );
    expect(accepted.status).toBe(200);
  });

  it('sends verification email automatically on register when a sender supports it', async () => {
    const delivered: EmailVerificationInput[] = [];
    const sender: EmailSender = {
      async sendInvitation(_input: InvitationEmailInput) {},
      async sendEmailVerification(input: EmailVerificationInput) {
        delivered.push(input);
      },
      async sendPasswordReset(_input: PasswordResetInput) {},
    };
    const core = new CloudAuth({
      dbPath: ':memory:',
      config: { issuer: 'https://auth.test' },
      emailSender: sender,
    });
    const app = createHttpApp(core);
    await register(app, 'alice@example.test', 'Alice');
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.to).toBe('alice@example.test');
    expect(delivered[0]?.token.length).toBeGreaterThan(20);
    const verify = await json(app, '/v1/auth/email/verify', {
      token: delivered[0]?.token,
    });
    expect(verify.status).toBe(200);
  });
});
