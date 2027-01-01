import type { MembershipRole, OAuthClientType } from './types';

export const DEFAULT_SCOPES = [
  'openid',
  'profile',
  'email',
  'offline_access',
  'cloud.api',
] as const;

export interface OAuthClientConfig {
  clientId: string;
  type: OAuthClientType;
  redirectUris: string[];
  /** 仅用于 loopback public client：允许 127.0.0.1 任意临时端口，但路径必须精确匹配。 */
  allowLoopbackPorts?: boolean;
  allowedScopes: string[];
  /** 仅 confidential client 使用；SHA-256 hex，不保存明文 secret。 */
  clientSecretHash?: string;
}

export interface RateLimitConfig {
  windowSeconds: number;
  loginMax: number;
  registerMax: number;
  deviceAuthorizationMax: number;
  deviceApproveMax: number;
  tokenMax: number;
  authorizeMax: number;
  tenantWriteMax: number;
}

export interface CloudAuthConfig {
  issuer: string;
  audience: string;
  accessTokenTtlSeconds: number;
  refreshIdleTtlSeconds: number;
  refreshAbsoluteTtlSeconds: number;
  authCodeTtlSeconds: number;
  deviceCodeTtlSeconds: number;
  userCodeTtlSeconds: number;
  webSessionTtlSeconds: number;
  clockSkewSeconds: number;
  devicePollIntervalSeconds: number;
  maxBodyBytes: number;
  clients: Record<string, OAuthClientConfig>;
  allowedCorsOrigins: string[];
  trustProxy: boolean;
  trustedProxyHops: number;
  adminTokenHash?: string;
  exposeInvitationToken: boolean;
  exposeEmailTokens: boolean;
  requireEmailVerification: boolean;
  emailVerificationTtlSeconds: number;
  passwordResetTtlSeconds: number;
  mfaIssuer: string;
  mfaTotpPeriodSeconds: number;
  mfaTotpDigits: number;
  mfaTotpWindow: number;
  mfaChallengeTtlSeconds: number;
  mfaRecoveryCodeCount: number;
  webAuthnRpId: string;
  webAuthnOrigin: string;
  webAuthnRpName: string;
  webAuthnChallengeTtlSeconds: number;
  webAuthnTimeoutMs: number;
  signingKeyRetentionSeconds: number;
  defaultMonthlyTokenLimit: number;
  modelUpstreamUrl: string | null;
  modelUpstreamApiKey: string | null;
  modelProxyTimeoutMs: number;
  tokenPriceMicrosPer1K: number;
  rateLimits: RateLimitConfig;
}

export type CloudAuthConfigOverrides = Partial<
  Omit<CloudAuthConfig, 'rateLimits'>
> & {
  rateLimits?: Partial<RateLimitConfig>;
};

const DEFAULT_RATE_LIMITS: RateLimitConfig = {
  windowSeconds: 60,
  loginMax: 10,
  registerMax: 5,
  deviceAuthorizationMax: 10,
  deviceApproveMax: 20,
  tokenMax: 60,
  authorizeMax: 30,
  tenantWriteMax: 30,
};

export function createDefaultConfig(
  overrides: CloudAuthConfigOverrides = {}
): CloudAuthConfig {
  const clients: Record<string, OAuthClientConfig> = {
    'liri-desktop': {
      clientId: 'liri-desktop',
      type: 'public',
      redirectUris: ['http://127.0.0.1/callback'],
      allowLoopbackPorts: true,
      allowedScopes: [...DEFAULT_SCOPES],
    },
    'liri-cli': {
      clientId: 'liri-cli',
      type: 'public',
      redirectUris: ['http://127.0.0.1/callback'],
      allowLoopbackPorts: true,
      allowedScopes: [...DEFAULT_SCOPES],
    },
    'liri-cloud-console': {
      clientId: 'liri-cloud-console',
      type: 'confidential',
      redirectUris: ['https://console.openliri.com/auth/callback'],
      allowedScopes: [...DEFAULT_SCOPES],
    },
  };

  const issuer = (overrides.issuer ?? 'https://auth.openliri.com').replace(
    /\/+$/,
    ''
  );
  return {
    issuer,
    audience: overrides.audience ?? 'openliri-cloud-api',
    accessTokenTtlSeconds: overrides.accessTokenTtlSeconds ?? 600,
    refreshIdleTtlSeconds:
      overrides.refreshIdleTtlSeconds ?? 30 * 24 * 60 * 60,
    refreshAbsoluteTtlSeconds:
      overrides.refreshAbsoluteTtlSeconds ?? 90 * 24 * 60 * 60,
    authCodeTtlSeconds: overrides.authCodeTtlSeconds ?? 60,
    deviceCodeTtlSeconds: overrides.deviceCodeTtlSeconds ?? 600,
    userCodeTtlSeconds: overrides.userCodeTtlSeconds ?? 300,
    webSessionTtlSeconds:
      overrides.webSessionTtlSeconds ?? 7 * 24 * 60 * 60,
    clockSkewSeconds: overrides.clockSkewSeconds ?? 60,
    devicePollIntervalSeconds: overrides.devicePollIntervalSeconds ?? 5,
    maxBodyBytes: overrides.maxBodyBytes ?? 64 * 1024,
    clients: overrides.clients ?? clients,
    allowedCorsOrigins: overrides.allowedCorsOrigins ?? [],
    trustProxy: overrides.trustProxy ?? false,
    trustedProxyHops: Math.max(1, Math.floor(overrides.trustedProxyHops ?? 1)),
    ...(overrides.adminTokenHash
      ? { adminTokenHash: overrides.adminTokenHash }
      : {}),
    exposeInvitationToken: overrides.exposeInvitationToken ?? false,
    exposeEmailTokens: overrides.exposeEmailTokens ?? false,
    requireEmailVerification: overrides.requireEmailVerification ?? false,
    emailVerificationTtlSeconds: overrides.emailVerificationTtlSeconds ?? 24 * 60 * 60,
    passwordResetTtlSeconds: overrides.passwordResetTtlSeconds ?? 60 * 60,
    mfaIssuer: overrides.mfaIssuer ?? 'openliri',
    mfaTotpPeriodSeconds: overrides.mfaTotpPeriodSeconds ?? 30,
    mfaTotpDigits: overrides.mfaTotpDigits ?? 6,
    mfaTotpWindow: overrides.mfaTotpWindow ?? 1,
    mfaChallengeTtlSeconds: overrides.mfaChallengeTtlSeconds ?? 300,
    mfaRecoveryCodeCount: overrides.mfaRecoveryCodeCount ?? 8,
    webAuthnRpId: overrides.webAuthnRpId ?? 'openliri.com',
    webAuthnOrigin:
      overrides.webAuthnOrigin ?? 'https://console.openliri.com',
    webAuthnRpName: overrides.webAuthnRpName ?? 'openliri',
    webAuthnChallengeTtlSeconds:
      overrides.webAuthnChallengeTtlSeconds ?? 300,
    webAuthnTimeoutMs: overrides.webAuthnTimeoutMs ?? 60_000,
    signingKeyRetentionSeconds: overrides.signingKeyRetentionSeconds ?? 86400,
    defaultMonthlyTokenLimit:
      overrides.defaultMonthlyTokenLimit ?? 1_000_000,
    modelUpstreamUrl: overrides.modelUpstreamUrl ?? null,
    modelUpstreamApiKey: overrides.modelUpstreamApiKey ?? null,
    modelProxyTimeoutMs: overrides.modelProxyTimeoutMs ?? 30_000,
    tokenPriceMicrosPer1K:
      overrides.tokenPriceMicrosPer1K ?? 0,
    rateLimits: {
      ...DEFAULT_RATE_LIMITS,
      ...overrides.rateLimits,
    },
  };
}

export function isValidRole(role: string): role is MembershipRole {
  return (
    role === 'owner' || role === 'admin' || role === 'member' || role === 'viewer'
  );
}

export function parseScopeSet(
  input: string | undefined | null,
  allowedScopes: readonly string[]
): string[] {
  const requested = (input ?? '')
    .split(/\s+/)
    .map((item) => item.trim())
    .filter(Boolean);
  const scopes = requested.length > 0 ? requested : ['openid', 'cloud.api'];
  const allowed = new Set(allowedScopes);
  for (const scope of scopes) {
    if (!allowed.has(scope)) {
      throw new Error(`scope_not_allowed:${scope}`);
    }
  }
  return [...new Set(scopes)];
}
