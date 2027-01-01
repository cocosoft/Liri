import { describe, expect, it } from 'bun:test';
import { newId } from '../src/crypto';
import { HttpError } from '../src/errors';
import { CloudAuthStore } from '../src/store';
import { TenantService } from '../src/tenantService';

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
  throw new Error('expected HttpError');
}

function setup() {
  let now = 1_800_000_000_000;
  const store = new CloudAuthStore(':memory:');
  const tenantService = new TenantService(store, { now: () => now });
  const owner = {
    id: newId('user'),
    email: 'owner@example.test',
    passwordHash: 'not-used',
    name: 'Owner',
    createdAt: now,
    emailVerified: true,
    emailVerifiedAt: now,
  };
  const member = {
    id: newId('user'),
    email: 'member@example.test',
    passwordHash: 'not-used',
    name: 'Member',
    createdAt: now,
    emailVerified: true,
    emailVerifiedAt: now,
  };
  store.insertUser(owner);
  store.insertUser(member);
  return {
    store,
    tenantService,
    owner,
    member,
    advance: (ms: number) => {
      now += ms;
      return now;
    },
  };
}

describe('TenantService', () => {
  it('creates a tenant and makes the creator owner', () => {
    const { tenantService, owner } = setup();
    const tenant = tenantService.createTenant(owner.id, 'Acme');
    expect(tenant.name).toBe('Acme');
    const membership = tenantService.assertMembership(tenant.id, owner.id);
    expect(membership.role).toBe('owner');
    expect(tenantService.listTenants(owner.id)).toEqual([
      { ...tenant, role: 'owner' },
    ]);
  });

  it('enforces invitation single-use, expiration and revocation', () => {
    const { tenantService, owner, member, advance } = setup();
    const tenant = tenantService.createTenant(owner.id, 'Acme');

    const first = tenantService.inviteMember(
      tenant.id,
      owner.id,
      member.email,
      'member'
    );
    expect(first.token.length).toBeGreaterThan(20);
    const accepted = tenantService.acceptInvitation(first.token, member.id);
    expect(accepted.role).toBe('member');
    expect(tenantService.assertMembership(tenant.id, member.id).role).toBe(
      'member'
    );
    expectHttpError(
      () => tenantService.acceptInvitation(first.token, member.id),
      400,
      'INVALID_INVITATION'
    );

    const second = tenantService.inviteMember(
      tenant.id,
      owner.id,
      'second@example.test',
      'member'
    );
    tenantService.revokeInvitation(tenant.id, owner.id, second.invitation.id);
    expectHttpError(
      () => tenantService.acceptInvitation(second.token, member.id),
      400,
      'INVALID_INVITATION'
    );

    const expiring = tenantService.inviteMember(
      tenant.id,
      owner.id,
      member.email,
      'viewer',
      1_000
    );
    advance(2_000);
    expectHttpError(
      () => tenantService.acceptInvitation(expiring.token, member.id),
      400,
      'INVITATION_EXPIRED'
    );
  });

  it('prevents role escalation and removing/demoting the last owner', () => {
    const { tenantService, owner, member } = setup();
    const tenant = tenantService.createTenant(owner.id, 'Acme');

    expectHttpError(
      () => tenantService.updateMemberRole(tenant.id, owner.id, owner.id, 'member'),
      409,
      'LAST_OWNER_REQUIRED'
    );
    expectHttpError(
      () => tenantService.removeMember(tenant.id, owner.id, owner.id),
      409,
      'LAST_OWNER_REQUIRED'
    );

    const invite = tenantService.inviteMember(
      tenant.id,
      owner.id,
      member.email,
      'member'
    );
    tenantService.acceptInvitation(invite.token, member.id);
    tenantService.updateMemberRole(tenant.id, owner.id, member.id, 'admin');

    expectHttpError(
      () => tenantService.updateMemberRole(tenant.id, member.id, owner.id, 'member'),
      403,
      'FORBIDDEN'
    );
    expectHttpError(
      () => tenantService.updateMemberRole(tenant.id, member.id, member.id, 'owner'),
      403,
      'FORBIDDEN'
    );

    tenantService.updateMemberRole(tenant.id, owner.id, member.id, 'owner');
    tenantService.removeMember(tenant.id, owner.id, owner.id);
    expect(tenantService.assertMembership(tenant.id, member.id).role).toBe(
      'owner'
    );
  });

  it('rejects cross-tenant resource access', () => {
    const { tenantService, owner, member } = setup();
    const tenant = tenantService.createTenant(owner.id, 'Acme');
    expectHttpError(
      () => tenantService.listMembers(tenant.id, member.id),
      403,
      'TENANT_FORBIDDEN'
    );
    expectHttpError(
      () => tenantService.assertMembership(tenant.id, member.id),
      403,
      'TENANT_FORBIDDEN'
    );
  });

  it('records minimal audit events without invitation tokens', () => {
    const { tenantService, owner, member } = setup();
    const tenant = tenantService.createTenant(owner.id, 'Acme');
    const invite = tenantService.inviteMember(
      tenant.id,
      owner.id,
      member.email,
      'member'
    );
    tenantService.acceptInvitation(invite.token, member.id);
    const events = tenantService.listAuditEvents(tenant.id, owner.id);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(invite.token);
    expect(events.map((event) => event.action)).toEqual(
      expect.arrayContaining([
        'tenant.create',
        'member.invite',
        'invitation.accept',
      ])
    );
  });
});
