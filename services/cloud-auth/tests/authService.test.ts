import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import {
  hashToken,
  pkceChallengeS256,
} from '../src/crypto';
import { HttpError } from '../src/errors';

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

async function expectHttpErrorAsync(
  fn: () => Promise<unknown>,
  status: number,
  code: string
): Promise<void> {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError);
    const httpError = error as HttpError;
    expect(httpError.status).toBe(status);
    expect(httpError.code).toBe(code);
    return;
  }
  throw new Error(`expected HttpError ${status} ${code}`);
}

function setup() {
  let now = 1_800_000_000_000;
  const core = new CloudAuth({
    dbPath: ':memory:',
    now: () => now,
    config: { issuer: 'https://auth.test' },
  });
  const { authService: auth, tenantService: tenants, store } = core;
  const register = (email: string, name = 'User') =>
    auth.registerUser({ email, password: 'correct-password', name });
  return {
    core,
    auth,
    tenants,
    store,
    register,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function issueCode(
  auth: ReturnType<typeof setup>['auth'],
  userId: string,
  options: {
    clientId?: string;
    redirectUri?: string;
    scope?: string;
    tenantId?: string;
    nonce?: string;
  } = {}
) {
  const verifier = 'a'.repeat(43);
  const redirectUri = options.redirectUri ?? 'http://127.0.0.1:43210/callback';
  const clientId = options.clientId ?? 'liri-desktop';
  const scope = options.scope ?? 'openid profile offline_access cloud.api';
  const codeResult = auth.issueAuthorizationCode({
    userId,
    clientId,
    redirectUri,
    codeChallenge: pkceChallengeS256(verifier),
    scope,
    nonce: options.nonce ?? 'nonce-1',
    tenantId: options.tenantId,
  });
  return {
    verifier,
    redirectUri,
    clientId,
    code: codeResult.code,
    tenantId: codeResult.tenantId,
  };
}

describe('AuthService', () => {
  it('registers users with a personal tenant and supports password/web sessions', () => {
    const { auth, tenants } = setup();
    const registered = auth.registerUser({
      email: 'Alice@Example.test',
      password: 'correct-password',
      name: 'Alice',
    });
    expect(registered.user.email).toBe('alice@example.test');
    expect(JSON.stringify(registered)).not.toContain('passwordHash');
    expect(tenants.assertMembership(registered.tenant.id, registered.user.id).role).toBe(
      'owner'
    );
    expectHttpError(
      () => auth.loginWithPassword('alice@example.test', 'wrong-password'),
      401,
      'INVALID_CREDENTIALS'
    );
    const user = auth.loginWithPassword('alice@example.test', 'correct-password');
    expect(user.id).toBe(registered.user.id);
    const webSession = auth.createWebSession(user.id);
    expect(auth.authenticateWebSession(webSession.token).id).toBe(user.id);
    auth.revokeWebSession(webSession.token);
    expectHttpError(
      () => auth.authenticateWebSession(webSession.token),
      401,
      'UNAUTHENTICATED'
    );
  });

  it('enforces authorization code single-use, redirect exactness and PKCE', () => {
    const { auth, register } = setup();
    const { user } = register('alice@example.test');
    const valid = issueCode(auth, user.id);

    expectHttpError(
      () =>
        auth.exchangeAuthorizationCode({
          code: valid.code,
          clientId: valid.clientId,
          redirectUri: valid.redirectUri,
          codeVerifier: 'b'.repeat(43),
        }),
      400,
      'invalid_grant'
    );

    const wrongRedirect = issueCode(auth, user.id);
    expectHttpError(
      () =>
        auth.exchangeAuthorizationCode({
          code: wrongRedirect.code,
          clientId: wrongRedirect.clientId,
          redirectUri: 'http://127.0.0.1:43210/other',
          codeVerifier: wrongRedirect.verifier,
        }),
      400,
      'invalid_grant'
    );

    const exchange = auth.exchangeAuthorizationCode({
      code: valid.code,
      clientId: valid.clientId,
      redirectUri: valid.redirectUri,
      codeVerifier: valid.verifier,
    });
    expect(exchange.token_type).toBe('Bearer');
    expect(exchange.refresh_token).toBeDefined();
    expect(exchange.id_token).toBeDefined();
    expect(exchange.access_token.split('.')).toHaveLength(3);
    const principal = auth.verifyAccessToken(exchange.access_token);
    expect(principal.userId).toBe(user.id);
    expect(principal.tenantId).toBe(valid.tenantId);
    expect(principal.role).toBe('owner');
    expect(principal.scope).toContain('cloud.api');

    expectHttpError(
      () =>
        auth.exchangeAuthorizationCode({
          code: valid.code,
          clientId: valid.clientId,
          redirectUri: valid.redirectUri,
          codeVerifier: valid.verifier,
        }),
      400,
      'invalid_grant'
    );

    expectHttpError(
      () =>
        auth.issueAuthorizationCode({
          userId: user.id,
          clientId: 'liri-desktop',
          redirectUri: 'http://localhost:43210/callback',
          codeChallenge: pkceChallengeS256('a'.repeat(43)),
        }),
      400,
      'invalid_redirect_uri'
    );
    expectHttpError(
      () =>
        auth.issueAuthorizationCode({
          userId: user.id,
          clientId: 'liri-desktop',
          redirectUri: 'http://127.0.0.1:43210/callback',
          codeChallenge: pkceChallengeS256('a'.repeat(43)),
          scope: 'openid admin',
        }),
      400,
      'invalid_scope'
    );
  });

  it('rotates refresh tokens and revokes the family/session on replay', () => {
    const { auth, register, store, advance } = setup();
    const { user } = register('alice@example.test');
    const issued = issueCode(auth, user.id);
    const tokens = auth.exchangeAuthorizationCode({
      code: issued.code,
      clientId: issued.clientId,
      redirectUri: issued.redirectUri,
      codeVerifier: issued.verifier,
    });
    const refresh = tokens.refresh_token;
    expect(refresh).toBeDefined();
    if (!refresh) throw new Error('missing refresh token');
    expect(store.findRefreshToken(refresh)).toBeNull();
    const stored = store.findRefreshToken(hashToken(refresh));
    expect(stored).not.toBeNull();
    expect(JSON.stringify(stored)).not.toContain(refresh);

    advance(1_000);
    const refreshed = auth.refreshToken({
      refreshToken: refresh,
      clientId: issued.clientId,
    });
    expect(refreshed.refresh_token).toBeDefined();
    expect(refreshed.access_token).not.toBe(tokens.access_token);
    expect(auth.verifyAccessToken(refreshed.access_token).userId).toBe(user.id);

    expectHttpError(
      () =>
        auth.refreshToken({
          refreshToken: refresh,
          clientId: issued.clientId,
        }),
      400,
      'invalid_grant'
    );
    expectHttpError(
      () => auth.verifyAccessToken(refreshed.access_token),
      401,
      'UNAUTHENTICATED'
    );
    expectHttpError(
      () =>
        auth.refreshToken({
          refreshToken: refreshed.refresh_token ?? '',
          clientId: issued.clientId,
        }),
      400,
      'invalid_grant'
    );
  });

  it('revokes refresh and access tokens on logout/revoke', () => {
    const { auth, register } = setup();
    const { user } = register('alice@example.test');
    const issued = issueCode(auth, user.id);
    const tokens = auth.exchangeAuthorizationCode({
      code: issued.code,
      clientId: issued.clientId,
      redirectUri: issued.redirectUri,
      codeVerifier: issued.verifier,
    });
    const refresh = tokens.refresh_token;
    if (!refresh) throw new Error('missing refresh token');
    auth.revokeToken({ token: refresh, clientId: issued.clientId });
    expectHttpError(
      () => auth.verifyAccessToken(tokens.access_token),
      401,
      'UNAUTHENTICATED'
    );
    expectHttpError(
      () =>
        auth.refreshToken({ refreshToken: refresh, clientId: issued.clientId }),
      400,
      'invalid_grant'
    );

    const issued2 = issueCode(auth, user.id);
    const tokens2 = auth.exchangeAuthorizationCode({
      code: issued2.code,
      clientId: issued2.clientId,
      redirectUri: issued2.redirectUri,
      codeVerifier: issued2.verifier,
    });
    auth.revokeToken({ token: tokens2.access_token, clientId: issued2.clientId });
    expectHttpError(
      () => auth.verifyAccessToken(tokens2.access_token),
      401,
      'UNAUTHENTICATED'
    );
  });

  it('binds access tokens to active tenant and validates membership on tenant switch', () => {
    const { auth, tenants, register } = setup();
    const { user, tenant: personalTenant } = register('alice@example.test');
    const secondTenant = tenants.createTenant(user.id, 'Second');
    const issued = issueCode(auth, user.id, { tenantId: personalTenant.id });
    const tokens = auth.exchangeAuthorizationCode({
      code: issued.code,
      clientId: issued.clientId,
      redirectUri: issued.redirectUri,
      codeVerifier: issued.verifier,
    });
    const refresh = tokens.refresh_token;
    if (!refresh) throw new Error('missing refresh token');
    expect(auth.verifyAccessToken(tokens.access_token).tenantId).toBe(
      personalTenant.id
    );

    const switched = auth.switchTenant({
      refreshToken: refresh,
      clientId: issued.clientId,
      tenantId: secondTenant.id,
    });
    const principal = auth.verifyAccessToken(switched.access_token);
    expect(principal.tenantId).toBe(secondTenant.id);
    expect(principal.role).toBe('owner');
    expectHttpError(
      () => auth.verifyAccessToken(tokens.access_token),
      401,
      'UNAUTHENTICATED'
    );
    expectHttpError(
      () =>
        auth.switchTenant({
          refreshToken: switched.refresh_token ?? '',
          clientId: issued.clientId,
          tenantId: 'tenant_missing',
        }),
      403,
      'TENANT_FORBIDDEN'
    );
  });

  it('rejects tokens after membership removal', () => {
    const { auth, tenants, register } = setup();
    const alice = register('alice@example.test', 'Alice');
    const bob = register('bob@example.test', 'Bob');
    const invite = tenants.inviteMember(
      alice.tenant.id,
      alice.user.id,
      bob.user.email,
      'member'
    );
    tenants.acceptInvitation(invite.token, bob.user.id);
    const issued = issueCode(auth, bob.user.id, { tenantId: alice.tenant.id });
    const tokens = auth.exchangeAuthorizationCode({
      code: issued.code,
      clientId: issued.clientId,
      redirectUri: issued.redirectUri,
      codeVerifier: issued.verifier,
    });
    expect(auth.verifyAccessToken(tokens.access_token).tenantId).toBe(alice.tenant.id);
    tenants.removeMember(alice.tenant.id, alice.user.id, bob.user.id);
    expectHttpError(
      () => auth.verifyAccessToken(tokens.access_token),
      401,
      'UNAUTHENTICATED'
    );
  });

  it('implements device flow pending, slow_down, approval, single-use and denial', async () => {
    const { auth, register, advance } = setup();
    const { user } = register('alice@example.test');
    const started = auth.startDeviceAuthorization({
      clientId: 'liri-cli',
      scope: 'openid offline_access cloud.api',
    });
    expect(started.user_code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(started.verification_uri).toBe('https://auth.test/device');

    await expectHttpErrorAsync(
      () =>
        Promise.resolve(
          auth.pollDeviceToken({ deviceCode: started.device_code, clientId: 'liri-cli' })
        ),
      400,
      'authorization_pending'
    );
    await expectHttpErrorAsync(
      () =>
        Promise.resolve(
          auth.pollDeviceToken({ deviceCode: started.device_code, clientId: 'liri-cli' })
        ),
      400,
      'slow_down'
    );
    advance(6_000);
    auth.approveDeviceAuthorization({
      userCode: started.user_code,
      userId: user.id,
    });
    const tokens = auth.pollDeviceToken({
      deviceCode: started.device_code,
      clientId: 'liri-cli',
    });
    expect(tokens.refresh_token).toBeDefined();
    expect(auth.verifyAccessToken(tokens.access_token).userId).toBe(user.id);
    expectHttpError(
      () =>
        auth.pollDeviceToken({
          deviceCode: started.device_code,
          clientId: 'liri-cli',
        }),
      400,
      'invalid_grant'
    );

    const denied = auth.startDeviceAuthorization({
      clientId: 'liri-cli',
      scope: 'openid cloud.api',
    });
    auth.denyDeviceAuthorization({ userCode: denied.user_code, userId: user.id });
    expectHttpError(
      () =>
        auth.pollDeviceToken({
          deviceCode: denied.device_code,
          clientId: 'liri-cli',
        }),
      400,
      'access_denied'
    );

    const expired = auth.startDeviceAuthorization({
      clientId: 'liri-cli',
      scope: 'openid cloud.api',
    });
    advance(601_000);
    expectHttpError(
      () =>
        auth.pollDeviceToken({
          deviceCode: expired.device_code,
          clientId: 'liri-cli',
        }),
      400,
      'expired_token'
    );
  });
});
