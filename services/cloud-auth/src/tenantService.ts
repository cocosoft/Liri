import {
  hashToken,
  newId,
  randomToken,
} from './crypto';
import { HttpError } from './errors';
import { isValidRole } from './config';
import {
  canGrantRole,
  canModifyMemberRole,
  canRemoveMember,
  hasTenantPermission,
  isElevatedRole,
} from './policy';
import type { CloudAuthStore, MemberView, TenantWithRole } from './store';
import type {
  AuditEventInput,
  InvitationRecord,
  MembershipRecord,
  MembershipRole,
  TenantRecord,
} from './types';

export interface TenantServiceOptions {
  now?: () => number;
  requireEmailVerification?: boolean;
}

const MAX_INVITATION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

interface AuditInput {
  actorId: string;
  tenantId: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  requestId?: string | null;
  clientId?: string | null;
  result?: 'success' | 'failure';
  reasonCode?: string | null;
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function validateEmail(email: string): void {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpError(400, 'VALIDATION_FAILED', 'Invalid email address');
  }
}

export class TenantService {
  private readonly now: () => number;
  private readonly requireEmailVerification: boolean;

  constructor(
    private readonly store: CloudAuthStore,
    options: TenantServiceOptions = {}
  ) {
    this.now = options.now ?? Date.now;
    this.requireEmailVerification = options.requireEmailVerification ?? false;
  }

  private recordAudit(input: AuditInput): void {
    const event: AuditEventInput = {
      id: newId('audit'),
      occurredAt: this.now(),
      actorType: 'user',
      actorId: input.actorId,
      tenantId: input.tenantId,
      action: input.action,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      result: input.result ?? 'success',
      requestId: input.requestId ?? null,
      clientId: input.clientId ?? null,
      reasonCode: input.reasonCode ?? null,
    };
    this.store.insertAuditEvent(event);
  }

  getMembership(tenantId: string, userId: string): MembershipRecord | null {
    return this.store.findMembership(tenantId, userId);
  }

  assertMembership(tenantId: string, userId: string): MembershipRecord {
    const membership = this.store.findMembership(tenantId, userId);
    if (!membership) {
      throw new HttpError(403, 'TENANT_FORBIDDEN', 'Tenant access denied');
    }
    return membership;
  }

  createTenant(
    actorUserId: string,
    name: string,
    requestId?: string
  ): TenantRecord {
    const actor = this.store.findUserById(actorUserId);
    if (!actor) {
      throw new HttpError(404, 'NOT_FOUND', 'User not found');
    }
    const normalizedName = name.trim();
    if (normalizedName.length === 0 || normalizedName.length > 100) {
      throw new HttpError(400, 'VALIDATION_FAILED', 'Invalid tenant name');
    }
    const now = this.now();
    const tenant: TenantRecord = {
      id: newId('tenant'),
      name: normalizedName,
      createdAt: now,
    };
    this.store.transaction(() => {
      this.store.insertTenant(tenant);
      this.store.insertMembership({
        tenantId: tenant.id,
        userId: actorUserId,
        role: 'owner',
        createdAt: now,
      });
      this.recordAudit({
        actorId: actorUserId,
        tenantId: tenant.id,
        action: 'tenant.create',
        resourceType: 'tenant',
        resourceId: tenant.id,
        requestId,
      });
    });
    return tenant;
  }

  listTenants(userId: string): TenantWithRole[] {
    return this.store.listTenantsForUser(userId);
  }

  exportTenantData(
    tenantId: string,
    actorId: string,
    requestId?: string
  ): {
    tenant: { id: string; name: string; createdAt: number };
    members: MemberView[];
    invitations: Array<Record<string, unknown>>;
    workspaces: Array<Record<string, unknown>>;
    cloudSessions: Array<Record<string, unknown>>;
  } {
    const tenant = this.store.findTenantById(tenantId);
    if (!tenant) {
      throw new HttpError(404, 'NOT_FOUND', 'Tenant not found');
    }
    const actor = this.assertMembership(tenantId, actorId);
    if (actor.role !== 'owner') {
      throw new HttpError(403, 'FORBIDDEN', 'Owner role required');
    }
    const members = this.store.listMembers(tenantId);
    const invitations = this.store
      .listInvitationsByTenant(tenantId)
      .map((invitation) => {
        const { tokenHash: _tokenHash, ...safe } = invitation;
        return safe as unknown as Record<string, unknown>;
      });
    const workspaces = this.store
      .listAllWorkspaces(tenantId)
      .map((workspace) => ({ ...workspace }));
    const cloudSessions = this.store
      .listAllCloudSessions(tenantId)
      .map((session) => ({ ...session }));
    this.recordAudit({
      actorId,
      tenantId,
      action: 'tenant.export',
      resourceType: 'tenant',
      resourceId: tenantId,
      requestId,
    });
    return { tenant, members, invitations, workspaces, cloudSessions };
  }

  deleteTenant(
    tenantId: string,
    actorId: string,
    confirmName: string,
    requestId?: string
  ): void {
    const tenant = this.store.findTenantById(tenantId);
    if (!tenant) {
      throw new HttpError(404, 'NOT_FOUND', 'Tenant not found');
    }
    const actor = this.assertMembership(tenantId, actorId);
    if (actor.role !== 'owner') {
      throw new HttpError(403, 'FORBIDDEN', 'Owner role required');
    }
    if (confirmName !== tenant.name) {
      throw new HttpError(
        400,
        'VALIDATION_FAILED',
        'Tenant name confirmation does not match'
      );
    }
    this.store.transaction(() => {
      this.store.deleteTenantData(tenantId);
      this.recordAudit({
        actorId,
        tenantId,
        action: 'tenant.delete',
        resourceType: 'tenant',
        resourceId: tenantId,
        requestId,
      });
    });
  }

  listTenantsPage(
    userId: string,
    limit: number,
    cursor?: { createdAt: number; id: string }
  ): TenantWithRole[] {
    return this.store.listTenantsPage(userId, limit, cursor);
  }

  listMembersPage(
    tenantId: string,
    actorId: string,
    limit: number,
    cursor?: { createdAt: number; userId: string },
    requestId?: string
  ): MemberView[] {
    const actor = this.assertMembership(tenantId, actorId);
    if (!hasTenantPermission(actor.role, 'listMembers')) {
      this.recordAudit({
        actorId,
        tenantId,
        action: 'member.list',
        resourceType: 'tenant',
        resourceId: tenantId,
        result: 'failure',
        reasonCode: 'FORBIDDEN',
        requestId,
      });
      throw new HttpError(403, 'FORBIDDEN', 'Insufficient role');
    }
    return this.store.listMembersPage(tenantId, limit, cursor);
  }

  listMembers(
    tenantId: string,
    actorId: string,
    requestId?: string
  ): MemberView[] {
    const actor = this.assertMembership(tenantId, actorId);
    if (!hasTenantPermission(actor.role, 'listMembers')) {
      this.recordAudit({
        actorId,
        tenantId,
        action: 'member.list',
        resourceType: 'tenant',
        resourceId: tenantId,
        result: 'failure',
        reasonCode: 'FORBIDDEN',
        requestId,
      });
      throw new HttpError(403, 'FORBIDDEN', 'Insufficient role');
    }
    return this.store.listMembers(tenantId);
  }

  inviteMember(
    tenantId: string,
    actorId: string,
    emailInput: string,
    roleInput: string,
    expiresInMs = 7 * 24 * 60 * 60 * 1000,
    requestId?: string
  ): { invitation: InvitationRecord; token: string } {
    const actor = this.assertMembership(tenantId, actorId);
    if (!hasTenantPermission(actor.role, 'invite')) {
      throw new HttpError(403, 'FORBIDDEN', 'Insufficient role');
    }
    if (!isValidRole(roleInput)) {
      throw new HttpError(400, 'VALIDATION_FAILED', 'Invalid role');
    }
    const role: MembershipRole = roleInput;
    if (!canGrantRole(actor.role, role)) {
      throw new HttpError(403, 'FORBIDDEN', 'Admin cannot grant elevated role');
    }
    const email = normalizeEmail(emailInput);
    validateEmail(email);
    if (
      !Number.isInteger(expiresInMs) ||
      expiresInMs <= 0 ||
      expiresInMs > MAX_INVITATION_TTL_MS
    ) {
      throw new HttpError(400, 'VALIDATION_FAILED', 'Invalid invitation expiry');
    }
    const now = this.now();
    const token = randomToken(32);
    const invitation: InvitationRecord = {
      id: newId('invitation'),
      tenantId,
      email,
      role,
      tokenHash: hashToken(token),
      createdBy: actorId,
      createdAt: now,
      expiresAt: now + Math.floor(expiresInMs),
      acceptedAt: null,
      acceptedBy: null,
      revokedAt: null,
    };
    this.store.insertInvitation(invitation);
    this.recordAudit({
      actorId,
      tenantId,
      action: 'member.invite',
      resourceType: 'invitation',
      resourceId: invitation.id,
      requestId,
    });
    return { invitation, token };
  }

  revokeInvitation(
    tenantId: string,
    actorId: string,
    invitationId: string,
    requestId?: string
  ): void {
    const actor = this.assertMembership(tenantId, actorId);
    if (!hasTenantPermission(actor.role, 'revokeInvitation')) {
      throw new HttpError(403, 'FORBIDDEN', 'Insufficient role');
    }
    const invitation = this.store.findInvitationById(invitationId);
    if (!invitation || invitation.tenantId !== tenantId) {
      throw new HttpError(404, 'NOT_FOUND', 'Invitation not found');
    }
    if (invitation.acceptedAt !== null) {
      throw new HttpError(409, 'CONFLICT', 'Invitation already accepted');
    }
    if (invitation.revokedAt !== null) return;
    this.store.revokeInvitation(invitationId, this.now());
    this.recordAudit({
      actorId,
      tenantId,
      action: 'invitation.revoke',
      resourceType: 'invitation',
      resourceId: invitationId,
      requestId,
    });
  }

  acceptInvitation(
    rawToken: string,
    userId: string,
    requestId?: string
  ): MembershipRecord {
    const invitation = this.store.findInvitationByTokenHash(hashToken(rawToken));
    if (
      !invitation ||
      invitation.acceptedAt !== null ||
      invitation.revokedAt !== null
    ) {
      throw new HttpError(400, 'INVALID_INVITATION', 'Invitation is invalid');
    }
    const now = this.now();
    if (now > invitation.expiresAt) {
      throw new HttpError(400, 'INVITATION_EXPIRED', 'Invitation expired');
    }
    const user = this.store.findUserById(userId);
    if (!user) {
      throw new HttpError(404, 'NOT_FOUND', 'User not found');
    }
    if (normalizeEmail(user.email) !== invitation.email) {
      throw new HttpError(403, 'INVITATION_FORBIDDEN', 'Invitation does not match user');
    }
    if (this.requireEmailVerification && !user.emailVerified) {
      throw new HttpError(
        403,
        'EMAIL_VERIFICATION_REQUIRED',
        'Email verification is required'
      );
    }
    const inviter = this.store.findMembership(
      invitation.tenantId,
      invitation.createdBy
    );
    if (
      !inviter ||
      !hasTenantPermission(inviter.role, 'invite') ||
      !canGrantRole(inviter.role, invitation.role)
    ) {
      throw new HttpError(403, 'FORBIDDEN', 'Inviter is no longer authorized');
    }
    const membership: MembershipRecord = {
      tenantId: invitation.tenantId,
      userId,
      role: invitation.role,
      createdAt: now,
    };
    this.store.transaction(() => {
      if (this.store.findMembership(invitation.tenantId, userId)) {
        throw new HttpError(409, 'ALREADY_MEMBER', 'User is already a member');
      }
      this.store.insertMembership(membership);
      if (!this.store.markInvitationAccepted(invitation.id, userId, now)) {
        throw new HttpError(400, 'INVALID_INVITATION', 'Invitation is no longer available');
      }
      this.recordAudit({
        actorId: userId,
        tenantId: invitation.tenantId,
        action: 'invitation.accept',
        resourceType: 'invitation',
        resourceId: invitation.id,
        requestId,
      });
    });
    return membership;
  }

  updateMemberRole(
    tenantId: string,
    actorId: string,
    targetUserId: string,
    roleInput: string,
    requestId?: string
  ): MembershipRecord {
    const actor = this.assertMembership(tenantId, actorId);
    if (!hasTenantPermission(actor.role, 'updateMemberRole')) {
      throw new HttpError(403, 'FORBIDDEN', 'Insufficient role');
    }
    const target = this.store.findMembership(tenantId, targetUserId);
    if (!target) {
      throw new HttpError(404, 'NOT_FOUND', 'Member not found');
    }
    if (!isValidRole(roleInput)) {
      throw new HttpError(400, 'VALIDATION_FAILED', 'Invalid role');
    }
    const role: MembershipRole = roleInput;
    if (!canModifyMemberRole(actor.role, target.role, role)) {
      throw new HttpError(403, 'FORBIDDEN', 'Insufficient role');
    }
    this.store.transaction(() => {
      if (
        target.role === 'owner' &&
        role !== 'owner' &&
        this.store.countOwners(tenantId) <= 1
      ) {
        throw new HttpError(409, 'LAST_OWNER_REQUIRED', 'Tenant must retain an owner');
      }
      this.store.updateMembershipRole(tenantId, targetUserId, role);
      if (isElevatedRole(target.role) && !isElevatedRole(role)) {
        this.store.revokeInvitationsByCreator(tenantId, targetUserId, this.now());
      }
      this.recordAudit({
        actorId,
        tenantId,
        action: 'member.role.update',
        resourceType: 'membership',
        resourceId: targetUserId,
        requestId,
      });
    });
    return {
      ...target,
      role,
    };
  }

  removeMember(
    tenantId: string,
    actorId: string,
    targetUserId: string,
    requestId?: string
  ): void {
    const actor = this.assertMembership(tenantId, actorId);
    const leavingSelf = actorId === targetUserId;
    if (!leavingSelf && !hasTenantPermission(actor.role, 'removeMember')) {
      throw new HttpError(403, 'FORBIDDEN', 'Insufficient role');
    }
    const target = this.store.findMembership(tenantId, targetUserId);
    if (!target) {
      throw new HttpError(404, 'NOT_FOUND', 'Member not found');
    }
    if (!leavingSelf && !canRemoveMember(actor.role, target.role)) {
      throw new HttpError(403, 'FORBIDDEN', 'Insufficient role');
    }
    this.store.transaction(() => {
      if (
        target.role === 'owner' &&
        this.store.countOwners(tenantId) <= 1
      ) {
        throw new HttpError(409, 'LAST_OWNER_REQUIRED', 'Tenant must retain an owner');
      }
      this.store.deleteMembership(tenantId, targetUserId);
      this.store.revokeUserTenantSessions(targetUserId, tenantId, this.now());
      this.store.revokeInvitationsByCreator(tenantId, targetUserId, this.now());
      this.recordAudit({
        actorId,
        tenantId,
        action: 'member.remove',
        resourceType: 'membership',
        resourceId: targetUserId,
        requestId,
      });
    });
  }

  listAuditEvents(
    tenantId: string,
    actorId: string,
    limit = 100
  ): AuditEventInput[] {
    const actor = this.assertMembership(tenantId, actorId);
    if (!hasTenantPermission(actor.role, 'viewAudit')) {
      throw new HttpError(403, 'FORBIDDEN', 'Insufficient role');
    }
    return this.store.listAuditEvents(tenantId, limit);
  }

  listAuditEventsPage(
    tenantId: string,
    actorId: string,
    limit: number,
    cursor?: { occurredAt: number; id: string }
  ): AuditEventInput[] {
    const actor = this.assertMembership(tenantId, actorId);
    if (!hasTenantPermission(actor.role, 'viewAudit')) {
      throw new HttpError(403, 'FORBIDDEN', 'Insufficient role');
    }
    return this.store.listAuditEventsPage(tenantId, limit, cursor);
  }

  recordCrossTenantDenial(
    tenantId: string,
    actorId: string,
    requestId?: string
  ): void {
    this.recordAudit({
      actorId,
      tenantId,
      action: 'tenant.access.denied',
      resourceType: 'tenant',
      resourceId: tenantId,
      result: 'failure',
      reasonCode: 'TENANT_FORBIDDEN',
      requestId,
    });
  }
}
