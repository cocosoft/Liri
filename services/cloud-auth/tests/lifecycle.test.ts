import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { pkceChallengeS256, sha256Hex } from '../src/crypto';
import { HttpError } from '../src/errors';
import { createHttpApp } from '../src/httpApp';

function expectHttpError(fn: () => unknown, status: number, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError);
    const httpError = error as HttpError;
    expect(httpError.status).toBe(status);
    expect(httpError.code).toBe(code);
    return;
  }
  throw new Error(`expected HttpError ${status} ${code}`);
}

function setup(config: Record<string, unknown> = {}) {
  let now = 1_800_000_000_000;
  const core = new CloudAuth({
    dbPath: ':memory:',
    now: () => now,
    config: { issuer: 'https://auth.test', ...config },
  });
  const app = createHttpApp(core);
  const advance = (ms: number) => {
    now += ms;
  };
  const register = async (email = 'alice@example.test') => {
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
    const cookie = (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    return { body: (await response.json()) as any, cookie };
  };
  const issueTokens = async (cookie: string) => {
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
    return (await tokenResponse.json()) as any;
  };
  return { core, app, register, issueTokens, advance };
}

describe('lifecycle and revocation hardening', () => {
  it('purges expired auth codes, device codes and web sessions idempotently', async () => {
    const { core, app, register, advance } = setup();
    const alice = await register();
    const verifier = 'a'.repeat(43);
    core.authService.issueAuthorizationCode({
      userId: alice.body.user.id,
      clientId: 'liri-desktop',
      redirectUri: 'http://127.0.0.1:43210/callback',
      codeChallenge: pkceChallengeS256(verifier),
      scope: 'openid profile offline_access cloud.api',
      nonce: 'nonce-1',
      tenantId: alice.body.tenant.id,
    });
    await app.handle(
      new Request('https://auth.test/oauth/device_authorization', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: 'liri-cli',
          scope: 'openid cloud.api',
        }).toString(),
      })
    );
    advance(8 * 24 * 60 * 60 * 1000);
    const first = core.store.purgeExpired(core.now());
    expect(first.authCodes).toBeGreaterThanOrEqual(1);
    expect(first.deviceCodes).toBeGreaterThanOrEqual(1);
    expect(first.webSessions).toBeGreaterThanOrEqual(1);
    const second = core.store.purgeExpired(core.now());
    expect(second.authCodes).toBe(0);
    expect(second.deviceCodes).toBe(0);
    expect(second.webSessions).toBe(0);
  });

  it('revokes all sessions for the account and supports single access-token revocation', async () => {
    const { core, app, register, issueTokens } = setup();
    const alice = await register();
    const first = await issueTokens(alice.cookie);
    const second = await issueTokens(alice.cookie);

    const revokeAll = await app.handle(
      new Request('https://auth.test/v1/auth/revoke-all', {
        method: 'POST',
        headers: { authorization: `Bearer ${first.access_token}` },
      })
    );
    expect(revokeAll.status).toBe(200);
    expectHttpError(
      () => core.authService.verifyAccessToken(second.access_token),
      401,
      'UNAUTHENTICATED'
    );
    expectHttpError(
      () =>
        core.authService.refreshToken({
          refreshToken: second.refresh_token,
          clientId: 'liri-desktop',
        }),
      400,
      'invalid_grant'
    );

    const third = await issueTokens(alice.cookie);
    const revokeSingle = await app.handle(
      new Request('https://auth.test/oauth/revoke', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          token: third.access_token,
          client_id: 'liri-desktop',
        }).toString(),
      })
    );
    expect(revokeSingle.status).toBe(200);
    expectHttpError(
      () => core.authService.verifyAccessToken(third.access_token),
      401,
      'UNAUTHENTICATED'
    );
    const refreshed = core.authService.refreshToken({
      refreshToken: third.refresh_token,
      clientId: 'liri-desktop',
    });
    expect(
      core.authService.verifyAccessToken(refreshed.access_token).userId
    ).toBe(alice.body.user.id);
  });

  it('rotates signing keys through the admin endpoint only with the configured token', async () => {
    const disabled = setup();
    const disabledResponse = await disabled.app.handle(
      new Request('https://auth.test/admin/rotate-keys', { method: 'POST' })
    );
    expect(disabledResponse.status).toBe(503);

    const { core, app } = setup({
      adminTokenHash: sha256Hex('admin-secret'),
    });
    const oldKid = core.keyRing.activeKid;
    const unauthorized = await app.handle(
      new Request('https://auth.test/admin/rotate-keys', { method: 'POST' })
    );
    expect(unauthorized.status).toBe(401);
    const rotated = await app.handle(
      new Request('https://auth.test/admin/rotate-keys', {
        method: 'POST',
        headers: { authorization: 'Bearer admin-secret' },
      })
    );
    expect(rotated.status).toBe(200);
    const body = (await rotated.json()) as any;
    expect(body.kid).not.toBe(oldKid);
    expect(core.keyRing.activeKid).toBe(body.kid);
    const kids = core.keyRing.jwks().keys.map((key) => key.kid);
    expect(kids).toContain(oldKid);
    expect(kids).toContain(body.kid);
  });
});
