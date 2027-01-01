export type MembershipRole = 'owner' | 'admin' | 'member' | 'viewer';

export type OAuthClientType = 'public' | 'confidential';

export interface UserRecord {
  id: string;
  email: string;
  passwordHash: string;
  name: string;
  createdAt: number;
  emailVerified: boolean;
  emailVerifiedAt: number | null;
}

export type EmailTokenPurpose = 'verify' | 'reset';

export interface EmailTokenRecord {
  tokenHash: string;
  userId: string;
  email: string;
  purpose: EmailTokenPurpose;
  expiresAt: number;
  usedAt: number | null;
  createdAt: number;
}

export interface TotpRecord {
  userId: string;
  secretEncrypted: string;
  confirmedAt: number | null;
  lastUsedStep: number | null;
  createdAt: number;
}

export interface MfaChallengeRecord {
  tokenHash: string;
  userId: string;
  expiresAt: number;
  usedAt: number | null;
  createdAt: number;
}

export interface WorkspaceRecord {
  id: string;
  tenantId: string;
  name: string;
  createdBy: string | null;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export interface CloudSessionRecord {
  id: string;
  tenantId: string;
  userId: string;
  workspaceId: string | null;
  title: string;
  content: unknown;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export interface TenantQuotaRecord {
  tenantId: string;
  monthlyTokenLimit: number;
  usedTokens: number;
  windowStartedAt: number;
  windowEndsAt: number;
  updatedAt: number;
}

export interface UsageEventRecord {
  id: string;
  tenantId: string;
  userId: string | null;
  workspaceId: string | null;
  sessionId: string | null;
  metric: string;
  quantity: number;
  costMicros: number;
  createdAt: number;
}

export interface BillingRefundRecord {
  id: string;
  invoiceId: string;
  tenantId: string;
  amountMicros: number;
  reason: string | null;
  createdBy: string | null;
  createdAt: number;
}

export interface AdminUserRecord {
  id: string;
  email: string;
  name: string;
  createdAt: number;
  emailVerified: boolean;
}

export interface AdminTenantRecord {
  id: string;
  name: string;
  createdAt: number;
  memberCount: number;
}

export interface BillingInvoiceRecord {
  id: string;
  tenantId: string;
  periodStart: number;
  periodEnd: number;
  totalQuantity: number;
  totalCostMicros: number;
  status: 'issued' | 'paid' | 'void';
  issuedBy: string | null;
  createdAt: number;
  paidAt: number | null;
}

export interface PasskeyRecord {
  credentialId: string;
  userId: string;
  publicKeyJwk: string;
  algorithm: number;
  signCount: number;
  transports: string | null;
  name: string | null;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface PasskeyChallengeRecord {
  tokenHash: string;
  userId: string;
  challenge: string;
  purpose: 'register' | 'authenticate';
  mfaChallengeHash: string | null;
  expiresAt: number;
  usedAt: number | null;
  createdAt: number;
}

export interface TenantRecord {
  id: string;
  name: string;
  createdAt: number;
}

export interface MembershipRecord {
  tenantId: string;
  userId: string;
  role: MembershipRole;
  createdAt: number;
}

export interface AuthCodeRecord {
  codeHash: string;
  clientId: string;
  userId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  nonce: string | null;
  tenantId: string;
  expiresAt: number;
  usedAt: number | null;
  createdAt: number;
}

export interface RefreshTokenRecord {
  tokenHash: string;
  familyId: string;
  sessionId: string;
  userId: string;
  clientId: string;
  tenantId: string;
  scope: string;
  expiresAt: number;
  absoluteExpiresAt: number;
  createdAt: number;
  replacedByHash: string | null;
  revokedAt: number | null;
}

export interface DeviceCodeRecord {
  deviceCodeHash: string;
  userCode: string;
  clientId: string;
  scope: string;
  intervalSeconds: number;
  expiresAt: number;
  createdAt: number;
  approvedBy: string | null;
  approvedAt: number | null;
  deniedAt: number | null;
  usedAt: number | null;
  lastPolledAt: number | null;
  tenantId: string | null;
}

export interface InvitationRecord {
  id: string;
  tenantId: string;
  email: string;
  role: MembershipRole;
  tokenHash: string;
  createdBy: string;
  createdAt: number;
  expiresAt: number;
  acceptedAt: number | null;
  acceptedBy: string | null;
  revokedAt: number | null;
}

export interface AuditEventInput {
  id: string;
  occurredAt: number;
  actorType: 'user' | 'service' | 'system';
  actorId: string;
  tenantId: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  result: 'success' | 'failure';
  requestId: string | null;
  clientId: string | null;
  reasonCode: string | null;
}

export interface AccessTokenPrincipal {
  userId: string;
  tenantId: string;
  sessionId: string;
  clientId: string;
  scope: string[];
  jti: string;
  role: MembershipRole;
}

export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  scope: string;
  refresh_token?: string;
  id_token?: string;
}
