import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { pkceChallengeS256 } from '../src/crypto';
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

function setup() {
  let now = 1_800_000_000_000;
  const core = new CloudAuth({
    dbPath: ':memory:',
    now: () => now,
    config: { issuer: 'https://auth.test' },
  });
  const register = (email: string, name: string) =>
    core.authService.registerUser({
      email,
      password: 'correct-password',
      name,
    });
  const issueTokens = (userId: string, tenantId: string) => {
    const verifier = 'a'.repeat(43);
    const issued = core.authService.issueAuthorizationCode({
      userId,
      clientId: 'liri-desktop',
      redirectUri: 'http://127.0.0.1:43210/callback',
      codeChallenge: pkceChallengeS256(verifier),
      scope: 'openid profile offline_access cloud.api',
      nonce: 'nonce-1',
      tenantId,
    });
    return core.authService.exchangeAuthorizationCode({
      code: issued.code,
      clientId: 'liri-desktop',
      redirectUri: 'http://127.0.0.1:43210/callback',
      codeVerifier: verifier,
    });
  };
  return { core, register, issueTokens };
}

describe('Phase 1 review hardening', () => {
  it('revokes pending invitations when the inviter is demoted', () => {
    const { core, register } = setup();
    const owner = register('owner@example.test', 'Owner');
    const admin = register('admin@example.test', 'Admin');
    const third = register('third@example.test', 'Third');
    const tenant = core.tenantService.createTenant(owner.user.id, 'Acme');
    const adminInvite = core.tenantService.inviteMember(
      tenant.id,
      owner.user.id,
      admin.user.email,
      'admin'
    );
    core.tenantService.acceptInvitation(adminInvite.token, admin.user.id);
    const thirdInvite = core.tenantService.inviteMember(
      tenant.id,
      admin.user.id,
      third.user.email,
      'member'
    );
    core.tenantService.updateMemberRole(
      tenant.id,
      owner.user.id,
      admin.user.id,
      'viewer'
    );
    expectHttpError(
      () => core.tenantService.acceptInvitation(thirdInvite.token, third.user.id),
      400,
      'INVALID_INVITATION'
    );
  });

  it('revokes sessions/refresh tokens on member removal and does not revive them after re-add', () => {
    const { core, register, issueTokens } = setup();
    const alice = register('alice@example.test', 'Alice');
    const bob = register('bob@example.test', 'Bob');
    const invite = core.tenantService.inviteMember(
      alice.tenant.id,
      alice.user.id,
      bob.user.email,
      'member'
    );
    core.tenantService.acceptInvitation(invite.token, bob.user.id);
    const tokens = issueTokens(bob.user.id, alice.tenant.id);
    const refresh = tokens.refresh_token ?? '';
    expect(refresh.length).toBeGreaterThan(0);

    core.tenantService.removeMember(alice.tenant.id, alice.user.id, bob.user.id);
    expectHttpError(
      () => core.authService.verifyAccessToken(tokens.access_token),
      401,
      'UNAUTHENTICATED'
    );

    const reInvite = core.tenantService.inviteMember(
      alice.tenant.id,
      alice.user.id,
      bob.user.email,
      'member'
    );
    core.tenantService.acceptInvitation(reInvite.token, bob.user.id);
    expectHttpError(
      () =>
        core.authService.refreshToken({
          refreshToken: refresh,
          clientId: 'liri-desktop',
        }),
      400,
      'invalid_grant'
    );
  });

  it('limits invitation expiry and keeps refresh working when audit insert fails', () => {
    const { core, register, issueTokens } = setup();
    const alice = register('alice@example.test', 'Alice');
    expectHttpError(
      () =>
        core.tenantService.inviteMember(
          alice.tenant.id,
          alice.user.id,
          'late@example.test',
          'member',
          31 * 24 * 60 * 60 * 1000
        ),
      400,
      'VALIDATION_FAILED'
    );

    const tokens = issueTokens(alice.user.id, alice.tenant.id);
    const refresh = tokens.refresh_token ?? '';
    core.store.insertAuditEvent = () => {
      throw new Error('audit down');
    };
    const refreshed = core.authService.refreshToken({
      refreshToken: refresh,
      clientId: 'liri-desktop',
    });
    expect(refreshed.access_token.split('.')).toHaveLength(3);
    expect(
      core.authService.verifyAccessToken(refreshed.access_token).userId
    ).toBe(alice.user.id);
  });
});
