import type { MembershipRole } from './types';

export type TenantPermission =
  | 'listMembers'
  | 'invite'
  | 'revokeInvitation'
  | 'updateMemberRole'
  | 'removeMember'
  | 'viewAudit'
  | 'readCloudResources'
  | 'writeCloudResources'
  | 'viewQuota'
  | 'manageQuota'
  | 'useModel';

const ROLE_PERMISSIONS: Record<MembershipRole, readonly TenantPermission[]> = {
  owner: [
    'listMembers',
    'invite',
    'revokeInvitation',
    'updateMemberRole',
    'removeMember',
    'viewAudit',
    'readCloudResources',
    'writeCloudResources',
    'viewQuota',
    'manageQuota',
    'useModel',
  ],
  admin: [
    'listMembers',
    'invite',
    'revokeInvitation',
    'updateMemberRole',
    'removeMember',
    'viewAudit',
    'readCloudResources',
    'writeCloudResources',
    'viewQuota',
    'useModel',
  ],
  member: ['readCloudResources', 'writeCloudResources', 'useModel'],
  viewer: ['readCloudResources'],
};

export function hasTenantPermission(
  role: MembershipRole,
  permission: TenantPermission
): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}

export function canGrantRole(
  actorRole: MembershipRole,
  grantRole: MembershipRole
): boolean {
  if (actorRole === 'owner') return true;
  if (actorRole === 'admin') {
    return grantRole === 'member' || grantRole === 'viewer';
  }
  return false;
}

export function canModifyMemberRole(
  actorRole: MembershipRole,
  targetRole: MembershipRole,
  nextRole: MembershipRole
): boolean {
  if (actorRole === 'owner') return true;
  if (actorRole === 'admin') {
    return (
      (targetRole === 'member' || targetRole === 'viewer') &&
      (nextRole === 'member' || nextRole === 'viewer')
    );
  }
  return false;
}

export function canRemoveMember(
  actorRole: MembershipRole,
  targetRole: MembershipRole
): boolean {
  if (actorRole === 'owner') return true;
  if (actorRole === 'admin') {
    return targetRole === 'member' || targetRole === 'viewer';
  }
  return false;
}

export function isElevatedRole(role: MembershipRole): boolean {
  return role === 'owner' || role === 'admin';
}
