import { randomBytes } from 'node:crypto';
import {
  parseScopeSet,
  type CloudAuthConfig,
  type OAuthClientConfig,
} from './config';
import {
  base64UrlDecode,
  base64UrlEncode,
  generateUserCode,
  hashPassword,
  hashToken,
  newId,
  randomToken,
  sha256Hex,
  timingSafeStringEqual,
  verifyPassword,
  verifyPkce,
} from './crypto';
import { HttpError } from './errors';
import type { JwtClaims, JwtKeyRing } from './jwt';
import { decryptSecret, encryptSecret } from './secretBox';
import type { CloudAuthStore } from './store';
import type { TenantService } from './tenantService';
import {
  generateTotpSecret,
  verifyTotpStep,
} from './totp';
import {
  decodeBase64UrlField,
  parseAttestationObject,
  parseAuthenticatorData,
  parseClientData,
  verifyAssertionSignature,
  verifyRpIdHash,
} from './webauthn';
import type {
  AccessTokenPrincipal,
  AuthCodeRecord,
  DeviceCodeRecord,
  PasskeyRecord,
  RefreshTokenRecord,
  TenantRecord,
  TokenResponse,
  UserRecord,
} from './types';

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  createdAt: number;
  emailVerified: boolean;
}

export interface RegisterUserResult {
  user: PublicUser;
  tenant: TenantRecord;
}

export interface IssueAuthorizationCodeInput {
  userId: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope?: string;
  nonce?: string;
  tenantId?: string;
}

export interface DeviceAuthorizationResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  interval: number;
  expires_in: number;
}

export interface AuthServiceOptions {
  now?: () => number;
  mfaKey?: Buffer;
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function validateEmail(email: string): void {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpError(400, 'VALIDATION_FAILED', 'Invalid email address');
  }
}

function toPublicUser(user: UserRecord): PublicUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    createdAt: user.createdAt,
    emailVerified: user.emailVerified,
  };
}

let dummyPasswordHash: string | null = null;

function getDummyPasswordHash(): string {
  if (!dummyPasswordHash) {
    dummyPasswordHash = hashPassword('dummy-password-for-timing');
  }
  return dummyPasswordHash;
}

export class AuthService {
  private readonly now: () => number;
  private readonly mfaKey: Buffer;

  constructor(
    private readonly store: CloudAuthStore,
    private readonly config: CloudAuthConfig,
    private readonly tenants: TenantService,
    private readonly keyRing: JwtKeyRing,
    options: AuthServiceOptions = {}
  ) {
    this.now = options.now ?? Date.now;
    this.mfaKey = options.mfaKey ?? randomBytes(32);
  }

  private audit(input: {
    actorId: string;
    tenantId: string | null;
    action: string;
    resourceType: string;
    resourceId: string | null;
    result?: 'success' | 'failure';
    requestId?: string | null;
    clientId?: string | null;
    reasonCode?: string | null;
    actorType?: 'user' | 'service' | 'system';
  }): void {
    try {
      this.store.insertAuditEvent({
        id: newId('audit'),
        occurredAt: this.now(),
        actorType: input.actorType ?? 'user',
        actorId: input.actorId,
        tenantId: input.tenantId,
        action: input.action,
        resourceType: input.resourceType,
        resourceId: input.resourceId,
        result: input.result ?? 'success',
        requestId: input.requestId ?? null,
        clientId: input.clientId ?? null,
        reasonCode: input.reasonCode ?? null,
      });
    } catch {
      // 审计写入失败不得改变已完成的认证/令牌状态；由部署侧监控与补偿处理。
    }
  }

  private getClient(clientId: string): OAuthClientConfig {
    if (!Object.hasOwn(this.config.clients, clientId)) {
      throw new HttpError(400, 'invalid_client', 'Unknown client');
    }
    const client = this.config.clients[clientId];
    if (!client) {
      throw new HttpError(400, 'invalid_client', 'Unknown client');
    }
    return client;
  }

  private verifyClientSecret(
    client: OAuthClientConfig,
    clientSecret?: string
  ): void {
    if (client.type !== 'confidential') return;
    if (
      !client.clientSecretHash ||
      !clientSecret ||
      !timingSafeStringEqual(sha256Hex(clientSecret), client.clientSecretHash)
    ) {
      throw new HttpError(400, 'invalid_client', 'Invalid client authentication');
    }
  }

  private normalizeScopes(
    client: OAuthClientConfig,
    scopeInput?: string
  ): string[] {
    try {
      return parseScopeSet(scopeInput, client.allowedScopes);
    } catch {
      throw new HttpError(400, 'invalid_scope', 'Requested scope is not allowed');
    }
  }

  private validateRedirectUri(
    client: OAuthClientConfig,
    redirectUri: string
  ): void {
    if (client.redirectUris.includes(redirectUri)) return;
    if (!client.allowLoopbackPorts) {
      throw new HttpError(400, 'invalid_redirect_uri', 'Redirect URI is not registered');
    }
    let parsed: URL;
    try {
      parsed = new URL(redirectUri);
    } catch {
      throw new HttpError(400, 'invalid_redirect_uri', 'Invalid redirect URI');
    }
    if (
      parsed.protocol !== 'http:' ||
      parsed.hostname !== '127.0.0.1' ||
      parsed.username.length > 0 ||
      parsed.password.length > 0 ||
      parsed.search.length > 0 ||
      parsed.hash.length > 0
    ) {
      throw new HttpError(400, 'invalid_redirect_uri', 'Invalid loopback redirect URI');
    }
    const matchesPath = client.redirectUris.some((registered) => {
      try {
        const parsedRegistered = new URL(registered);
        return (
          parsedRegistered.protocol === 'http:' &&
          parsedRegistered.hostname === '127.0.0.1' &&
          parsedRegistered.pathname === parsed.pathname
        );
      } catch {
        return false;
      }
    });
    if (!matchesPath) {
      throw new HttpError(400, 'invalid_redirect_uri', 'Redirect URI path is not registered');
    }
  }

  private resolveTenant(userId: string, tenantId?: string): string {
    if (tenantId) {
      this.tenants.assertMembership(tenantId, userId);
      return tenantId;
    }
    const tenants = this.tenants.listTenants(userId);
    if (tenants.length === 0) {
      throw new HttpError(403, 'TENANT_FORBIDDEN', 'No tenant membership');
    }
    return tenants[0].id;
  }

  private signAccessToken(params: {
    userId: string;
    tenantId: string;
    sessionId: string;
    clientId: string;
    scope: string;
    now: number;
  }): string {
    const iat = Math.floor(params.now / 1000);
    const claims: JwtClaims = {
      iss: this.config.issuer,
      sub: params.userId,
      aud: this.config.audience,
      iat,
      exp: iat + this.config.accessTokenTtlSeconds,
      jti: newId('jti'),
      scope: params.scope,
      tid: params.tenantId,
      sid: params.sessionId,
      client_id: params.clientId,
    };
    return this.keyRing.sign(claims);
  }

  private signIdToken(params: {
    userId: string;
    clientId: string;
    scope: string;
    nonce: string | null;
    now: number;
  }): string {
    const user = this.store.findUserById(params.userId);
    if (!user) {
      throw new HttpError(404, 'NOT_FOUND', 'User not found');
    }
    const scopeList = params.scope.split(/\s+/).filter(Boolean);
    const iat = Math.floor(params.now / 1000);
    const claims: JwtClaims = {
      iss: this.config.issuer,
      sub: user.id,
      aud: params.clientId,
      iat,
      exp: iat + this.config.accessTokenTtlSeconds,
      ...(params.nonce ? { nonce: params.nonce } : {}),
      ...(scopeList.includes('profile') ? { name: user.name } : {}),
      ...(scopeList.includes('email') ? { email: user.email } : {}),
    };
    return this.keyRing.sign(claims);
  }

  private issueTokens(params: {
    userId: string;
    clientId: string;
    tenantId: string;
    sessionId: string;
    scope: string;
    nonce: string | null;
    now: number;
    rotateFromHash?: string;
    refreshFamilyId?: string;
    refreshAbsoluteExpiresAt?: number;
  }): TokenResponse {
    const scopeList = params.scope.split(/\s+/).filter(Boolean);
    const accessToken = this.signAccessToken({
      userId: params.userId,
      tenantId: params.tenantId,
      sessionId: params.sessionId,
      clientId: params.clientId,
      scope: params.scope,
      now: params.now,
    });
    const response: TokenResponse = {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: this.config.accessTokenTtlSeconds,
      scope: scopeList.join(' '),
    };

    if (scopeList.includes('offline_access')) {
      const raw = randomToken(32);
      const tokenHash = hashToken(raw);
      const familyId = params.refreshFamilyId ?? newId('family');
      const absoluteExpiresAt =
        params.refreshAbsoluteExpiresAt ??
        params.now + this.config.refreshAbsoluteTtlSeconds * 1000;
      const expiresAt = Math.min(
        params.now + this.config.refreshIdleTtlSeconds * 1000,
        absoluteExpiresAt
      );
      if (expiresAt <= params.now) {
        throw new HttpError(400, 'invalid_grant', 'Refresh token expired');
      }
      if (params.rotateFromHash) {
        const rotated = this.store.markRefreshTokenRotated(
          params.rotateFromHash,
          tokenHash,
          params.now
        );
        if (!rotated) {
          throw new HttpError(
            400,
            'invalid_grant',
            'Refresh token already used',
            'REFRESH_TOKEN_REUSE'
          );
        }
      }
      const record: RefreshTokenRecord = {
        tokenHash,
        familyId,
        sessionId: params.sessionId,
        userId: params.userId,
        clientId: params.clientId,
        tenantId: params.tenantId,
        scope: params.scope,
        expiresAt,
        absoluteExpiresAt,
        createdAt: params.now,
        replacedByHash: null,
        revokedAt: null,
      };
      this.store.insertRefreshToken(record);
      response.refresh_token = raw;
    }

    if (scopeList.includes('openid')) {
      response.id_token = this.signIdToken({
        userId: params.userId,
        clientId: params.clientId,
        scope: params.scope,
        nonce: params.nonce,
        now: params.now,
      });
    }
    return response;
  }

  getUserById(userId: string): PublicUser | null {
    const user = this.store.findUserById(userId);
    return user ? toPublicUser(user) : null;
  }

  registerUser(input: {
    email: string;
    password: string;
    name: string;
    requestId?: string;
  }): RegisterUserResult {
    const email = normalizeEmail(input.email);
    validateEmail(email);
    if (typeof input.password !== 'string' || input.password.length < 8) {
      throw new HttpError(400, 'VALIDATION_FAILED', 'Password must be at least 8 characters');
    }
    const name = input.name.trim();
    if (name.length === 0 || name.length > 100) {
      throw new HttpError(400, 'VALIDATION_FAILED', 'Invalid name');
    }
    if (this.store.findUserByEmail(email)) {
      throw new HttpError(409, 'EMAIL_IN_USE', 'Email is already registered');
    }
    const now = this.now();
    const user: UserRecord = {
      id: newId('user'),
      email,
      passwordHash: hashPassword(input.password),
      name,
      createdAt: now,
      emailVerified: false,
      emailVerifiedAt: null,
    };
    this.store.insertUser(user);
    const tenant = this.tenants.createTenant(user.id, 'Personal');
    this.audit({
      actorId: user.id,
      tenantId: tenant.id,
      action: 'user.register',
      resourceType: 'user',
      resourceId: user.id,
      requestId: input.requestId ?? null,
    });
    return { user: toPublicUser(user), tenant };
  }

  beginPasswordLogin(
    emailInput: string,
    password: string,
    requestId?: string
  ): {
    mfaRequired: boolean;
    user?: PublicUser;
    challengeToken?: string;
    expiresAt?: number;
  } {
    const email = normalizeEmail(emailInput);
    const user = this.store.findUserByEmail(email);
    const passwordOk = user
      ? verifyPassword(password, user.passwordHash)
      : verifyPassword(password, getDummyPasswordHash()) && false;
    if (!user || !passwordOk) {
      this.audit({
        actorId: 'anonymous',
        tenantId: null,
        action: 'auth.login',
        resourceType: 'user',
        resourceId: null,
        result: 'failure',
        reasonCode: 'INVALID_CREDENTIALS',
        requestId: requestId ?? null,
      });
      throw new HttpError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
    }
    if (this.hasMfaFactor(user.id)) {
      const now = this.now();
      const challengeToken = randomToken(32);
      const expiresAt = now + this.config.mfaChallengeTtlSeconds * 1000;
      this.store.insertMfaChallenge({
        tokenHash: hashToken(challengeToken),
        userId: user.id,
        expiresAt,
        usedAt: null,
        createdAt: now,
      });
      this.audit({
        actorId: user.id,
        tenantId: null,
        action: 'auth.mfa.challenge',
        resourceType: 'user',
        resourceId: user.id,
        requestId: requestId ?? null,
      });
      return { mfaRequired: true, challengeToken, expiresAt };
    }
    this.audit({
      actorId: user.id,
      tenantId: null,
      action: 'auth.login',
      resourceType: 'user',
      resourceId: user.id,
      requestId: requestId ?? null,
    });
    return { mfaRequired: false, user: toPublicUser(user) };
  }

  loginWithPassword(
    emailInput: string,
    password: string,
    requestId?: string
  ): PublicUser {
    const result = this.beginPasswordLogin(emailInput, password, requestId);
    if (result.mfaRequired || !result.user) {
      throw new HttpError(401, 'MFA_REQUIRED', 'MFA verification required');
    }
    return result.user;
  }

  private hasMfaFactor(userId: string): boolean {
    const totp = this.store.findTotp(userId);
    return Boolean(
      (totp && totp.confirmedAt !== null) || this.store.countPasskeys(userId) > 0
    );
  }

  private verifyMfaCode(
    userId: string,
    code: string
  ): 'totp' | 'recovery' | null {
    const now = this.now();
    const totp = this.store.findTotp(userId);
    if (totp && totp.confirmedAt !== null) {
      try {
        const secret = decryptSecret(totp.secretEncrypted, this.mfaKey);
        const step = verifyTotpStep(code, secret, now, {
          periodSeconds: this.config.mfaTotpPeriodSeconds,
          digits: this.config.mfaTotpDigits,
          window: this.config.mfaTotpWindow,
        });
        if (
          step !== null &&
          (totp.lastUsedStep === null || step > totp.lastUsedStep)
        ) {
          this.store.updateTotpLastUsedStep(userId, step);
          return 'totp';
        }
      } catch {
        // 解密失败按无效验证码处理。
      }
    }
    if (this.store.consumeRecoveryCode(userId, hashToken(code), now)) {
      return 'recovery';
    }
    return null;
  }

  verifyMfaChallenge(
    challengeToken: string,
    code: string,
    requestId?: string
  ): PublicUser {
    const now = this.now();
    const tokenHash = hashToken(challengeToken);
    const challenge = this.store.findMfaChallenge(tokenHash);
    if (
      !challenge ||
      challenge.usedAt !== null ||
      now > challenge.expiresAt
    ) {
      throw new HttpError(
        400,
        'INVALID_MFA_CHALLENGE',
        'Invalid or expired MFA challenge'
      );
    }
    const user = this.store.findUserById(challenge.userId);
    if (!user) {
      throw new HttpError(400, 'INVALID_MFA_CHALLENGE', 'Invalid MFA challenge');
    }
    const method = this.verifyMfaCode(user.id, code);
    if (!method) {
      this.audit({
        actorId: user.id,
        tenantId: null,
        action: 'auth.mfa.failed',
        resourceType: 'user',
        resourceId: user.id,
        result: 'failure',
        reasonCode: 'INVALID_MFA_CODE',
        requestId: requestId ?? null,
      });
      throw new HttpError(400, 'INVALID_MFA_CODE', 'Invalid MFA code');
    }
    this.store.transaction(() => {
      if (!this.store.consumeMfaChallenge(tokenHash, now)) {
        throw new HttpError(
          400,
          'INVALID_MFA_CHALLENGE',
          'MFA challenge already used'
        );
      }
      this.audit({
        actorId: user.id,
        tenantId: null,
        action: 'auth.login',
        resourceType: 'user',
        resourceId: user.id,
        requestId: requestId ?? null,
      });
      if (method === 'recovery') {
        this.audit({
          actorId: user.id,
          tenantId: null,
          action: 'auth.mfa.recovery_used',
          resourceType: 'user',
          resourceId: user.id,
          requestId: requestId ?? null,
        });
      }
    });
    return toPublicUser(user);
  }

  getMfaStatus(userId: string): {
    enabled: boolean;
    totpEnabled: boolean;
    passkeyCount: number;
  } {
    const totp = this.store.findTotp(userId);
    const totpEnabled = Boolean(totp && totp.confirmedAt !== null);
    const passkeyCount = this.store.countPasskeys(userId);
    return {
      enabled: totpEnabled || passkeyCount > 0,
      totpEnabled,
      passkeyCount,
    };
  }

  enrollTotpMfa(
    userId: string,
    requestId?: string
  ): { secret: string; otpauthUri: string } {
    const user = this.store.findUserById(userId);
    if (!user) {
      throw new HttpError(404, 'NOT_FOUND', 'User not found');
    }
    const existing = this.store.findTotp(userId);
    if (existing && existing.confirmedAt !== null) {
      throw new HttpError(409, 'MFA_ALREADY_ENABLED', 'MFA is already enabled');
    }
    const secret = generateTotpSecret();
    const encrypted = encryptSecret(secret, this.mfaKey);
    this.store.upsertTotpPending(userId, encrypted, this.now());
    this.audit({
      actorId: user.id,
      tenantId: null,
      action: 'user.mfa.enroll',
      resourceType: 'user',
      resourceId: user.id,
      requestId: requestId ?? null,
    });
    const issuer = encodeURIComponent(this.config.mfaIssuer);
    const account = encodeURIComponent(user.email);
    const otpauthUri = `otpauth://totp/${issuer}:${account}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=${this.config.mfaTotpDigits}&period=${this.config.mfaTotpPeriodSeconds}`;
    return { secret, otpauthUri };
  }

  confirmTotpMfa(
    userId: string,
    code: string,
    requestId?: string
  ): { recoveryCodes: string[] } {
    const totp = this.store.findTotp(userId);
    if (!totp) {
      throw new HttpError(400, 'MFA_NOT_ENROLLED', 'MFA enrollment required');
    }
    if (totp.confirmedAt !== null) {
      throw new HttpError(409, 'MFA_ALREADY_ENABLED', 'MFA is already enabled');
    }
    let secret: string;
    try {
      secret = decryptSecret(totp.secretEncrypted, this.mfaKey);
    } catch {
      throw new HttpError(400, 'INVALID_MFA_CODE', 'Invalid MFA code');
    }
    const now = this.now();
    const step = verifyTotpStep(code, secret, now, {
      periodSeconds: this.config.mfaTotpPeriodSeconds,
      digits: this.config.mfaTotpDigits,
      window: this.config.mfaTotpWindow,
    });
    if (step === null) {
      throw new HttpError(400, 'INVALID_MFA_CODE', 'Invalid MFA code');
    }
    const recoveryCodes = new Set<string>();
    while (recoveryCodes.size < this.config.mfaRecoveryCodeCount) {
      recoveryCodes.add(generateUserCode());
    }
    const codes = [...recoveryCodes];
    this.store.transaction(() => {
      this.store.confirmTotp(userId, now);
      this.store.updateTotpLastUsedStep(userId, step);
      this.store.deleteRecoveryCodes(userId);
      for (const recoveryCode of codes) {
        this.store.insertRecoveryCode(userId, hashToken(recoveryCode), now);
      }
      this.audit({
        actorId: userId,
        tenantId: null,
        action: 'user.mfa.enabled',
        resourceType: 'user',
        resourceId: userId,
        requestId: requestId ?? null,
      });
    });
    return { recoveryCodes: codes };
  }

  regenerateRecoveryCodes(
    userId: string,
    password: string,
    code: string,
    requestId?: string
  ): { recoveryCodes: string[] } {
    const user = this.store.findUserById(userId);
    if (!user) {
      throw new HttpError(404, 'NOT_FOUND', 'User not found');
    }
    const totp = this.store.findTotp(userId);
    if (!totp || totp.confirmedAt === null) {
      throw new HttpError(400, 'MFA_NOT_ENABLED', 'MFA is not enabled');
    }
    if (!verifyPassword(password, user.passwordHash)) {
      throw new HttpError(
        401,
        'INVALID_CREDENTIALS',
        'Invalid credentials'
      );
    }
    if (!code || !this.verifyMfaCode(userId, code.trim())) {
      throw new HttpError(401, 'INVALID_MFA_CODE', 'Invalid MFA code');
    }
    const recoveryCodes = new Set<string>();
    while (recoveryCodes.size < this.config.mfaRecoveryCodeCount) {
      recoveryCodes.add(generateUserCode());
    }
    const codes = [...recoveryCodes];
    const now = this.now();
    this.store.transaction(() => {
      this.store.deleteRecoveryCodes(userId);
      for (const recoveryCode of codes) {
        this.store.insertRecoveryCode(userId, hashToken(recoveryCode), now);
      }
      this.audit({
        actorId: user.id,
        tenantId: null,
        action: 'user.mfa.recovery_codes_regenerated',
        resourceType: 'user',
        resourceId: user.id,
        requestId: requestId ?? null,
      });
    });
    return { recoveryCodes: codes };
  }

  disableTotpMfa(
    userId: string,
    password: string,
    code: string,
    requestId?: string
  ): { enabled: false } {
    const user = this.store.findUserById(userId);
    if (!user) {
      throw new HttpError(404, 'NOT_FOUND', 'User not found');
    }
    if (!verifyPassword(password, user.passwordHash)) {
      throw new HttpError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
    }
    if (!this.verifyMfaCode(userId, code)) {
      throw new HttpError(400, 'INVALID_MFA_CODE', 'Invalid MFA code');
    }
    this.store.transaction(() => {
      this.store.deleteTotp(userId);
      this.store.deleteRecoveryCodes(userId);
      this.audit({
        actorId: userId,
        tenantId: null,
        action: 'user.mfa.disabled',
        resourceType: 'user',
        resourceId: userId,
        requestId: requestId ?? null,
      });
    });
    return { enabled: false };
  }

  private passkeySummary(record: PasskeyRecord): {
    id: string;
    name: string | null;
    transports: string | null;
    createdAt: number;
    lastUsedAt: number | null;
  } {
    return {
      id: record.credentialId,
      name: record.name,
      transports: record.transports,
      createdAt: record.createdAt,
      lastUsedAt: record.lastUsedAt,
    };
  }

  getPasskeyRegistrationOptions(userId: string): {
    challenge: string;
    rp: { name: string; id: string };
    user: { id: string; name: string; displayName: string };
    pubKeyCredParams: Array<{ type: 'public-key'; alg: number }>;
    timeout: number;
    attestation: 'none';
    authenticatorSelection: {
      residentKey: 'preferred';
      userVerification: 'preferred';
    };
  } {
    const user = this.store.findUserById(userId);
    if (!user) {
      throw new HttpError(404, 'NOT_FOUND', 'User not found');
    }
    const now = this.now();
    const challenge = randomToken(32);
    this.store.insertPasskeyChallenge({
      tokenHash: hashToken(challenge),
      userId,
      challenge,
      purpose: 'register',
      mfaChallengeHash: null,
      expiresAt: now + this.config.webAuthnChallengeTtlSeconds * 1000,
      usedAt: null,
      createdAt: now,
    });
    return {
      challenge,
      rp: { name: this.config.webAuthnRpName, id: this.config.webAuthnRpId },
      user: {
        id: base64UrlEncode(user.id),
        name: user.email,
        displayName: user.name,
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      timeout: this.config.webAuthnTimeoutMs,
      attestation: 'none',
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'preferred',
      },
    };
  }

  verifyPasskeyRegistration(
    userId: string,
    input: {
      credentialId: string;
      clientDataJSON: string;
      attestationObject: string;
      transports?: string;
      name?: string;
    },
    requestId?: string
  ): {
    passkey: {
      id: string;
      name: string | null;
      transports: string | null;
      createdAt: number;
      lastUsedAt: number | null;
    };
  } {
    const user = this.store.findUserById(userId);
    if (!user) {
      throw new HttpError(404, 'NOT_FOUND', 'User not found');
    }
    const now = this.now();
    let clientDataBytes: Buffer;
    let attestationBytes: Buffer;
    try {
      clientDataBytes = decodeBase64UrlField(input.clientDataJSON);
      attestationBytes = decodeBase64UrlField(input.attestationObject);
    } catch {
      throw new HttpError(400, 'INVALID_PASSKEY', 'Invalid passkey payload');
    }
    let clientData;
    try {
      clientData = parseClientData(clientDataBytes, {
        type: 'webauthn.create',
        origin: this.config.webAuthnOrigin,
      });
    } catch {
      throw new HttpError(400, 'INVALID_PASSKEY', 'Invalid passkey client data');
    }
    const challenge = this.store.findPasskeyChallenge(
      hashToken(clientData.challenge)
    );
    if (
      !challenge ||
      challenge.purpose !== 'register' ||
      challenge.userId !== user.id ||
      challenge.usedAt !== null ||
      now > challenge.expiresAt ||
      challenge.challenge !== clientData.challenge
    ) {
      throw new HttpError(
        400,
        'INVALID_PASSKEY_CHALLENGE',
        'Invalid or expired passkey challenge'
      );
    }
    let attestation;
    try {
      attestation = parseAttestationObject(attestationBytes);
    } catch {
      throw new HttpError(400, 'INVALID_PASSKEY', 'Invalid passkey attestation');
    }
    if (!verifyRpIdHash(attestation.rpIdHash, this.config.webAuthnRpId)) {
      throw new HttpError(400, 'INVALID_PASSKEY', 'Passkey RP ID mismatch');
    }
    if ((attestation.flags & 0x01) === 0) {
      throw new HttpError(400, 'INVALID_PASSKEY', 'User presence required');
    }
    const credentialId = base64UrlEncode(attestation.credentialId);
    if (!timingSafeStringEqual(credentialId, input.credentialId)) {
      throw new HttpError(400, 'INVALID_PASSKEY', 'Credential ID mismatch');
    }
    if (this.store.findPasskey(credentialId)) {
      throw new HttpError(409, 'PASSKEY_EXISTS', 'Passkey already registered');
    }
    const record: PasskeyRecord = {
      credentialId,
      userId: user.id,
      publicKeyJwk: JSON.stringify(attestation.publicKeyJwk),
      algorithm: attestation.algorithm,
      signCount: attestation.signCount,
      transports: input.transports ?? null,
      name: input.name ?? null,
      createdAt: now,
      lastUsedAt: null,
    };
    this.store.transaction(() => {
      if (!this.store.consumePasskeyChallenge(challenge.tokenHash, now)) {
        throw new HttpError(
          400,
          'INVALID_PASSKEY_CHALLENGE',
          'Passkey challenge already used'
        );
      }
      this.store.insertPasskey(record);
      this.audit({
        actorId: user.id,
        tenantId: null,
        action: 'user.passkey.add',
        resourceType: 'passkey',
        resourceId: credentialId,
        requestId: requestId ?? null,
      });
    });
    return { passkey: this.passkeySummary(record) };
  }

  listPasskeys(userId: string): {
    passkeys: Array<{
      id: string;
      name: string | null;
      transports: string | null;
      createdAt: number;
      lastUsedAt: number | null;
    }>;
  } {
    return {
      passkeys: this.store.listPasskeys(userId).map((record) =>
        this.passkeySummary(record)
      ),
    };
  }

  deletePasskey(
    userId: string,
    credentialId: string,
    requestId?: string
  ): { deleted: true } {
    if (!this.store.deletePasskey(userId, credentialId)) {
      throw new HttpError(404, 'NOT_FOUND', 'Passkey not found');
    }
    this.audit({
      actorId: userId,
      tenantId: null,
      action: 'user.passkey.remove',
      resourceType: 'passkey',
      resourceId: credentialId,
      requestId: requestId ?? null,
    });
    return { deleted: true };
  }

  getPasskeyAuthenticationOptions(input: {
    mfaChallengeToken: string;
  }): {
    challenge: string;
    rpId: string;
    timeout: number;
    allowCredentials: Array<{ type: 'public-key'; id: string }>;
    userVerification: 'preferred';
  } {
    const mfaTokenHash = hashToken(input.mfaChallengeToken);
    const mfaChallenge = this.store.findMfaChallenge(mfaTokenHash);
    const now = this.now();
    if (
      !mfaChallenge ||
      mfaChallenge.usedAt !== null ||
      now > mfaChallenge.expiresAt
    ) {
      throw new HttpError(
        400,
        'INVALID_MFA_CHALLENGE',
        'Invalid or expired MFA challenge'
      );
    }
    const passkeys = this.store.listPasskeys(mfaChallenge.userId);
    if (passkeys.length === 0) {
      throw new HttpError(400, 'PASSKEY_NOT_ENROLLED', 'No passkey enrolled');
    }
    const challenge = randomToken(32);
    this.store.insertPasskeyChallenge({
      tokenHash: hashToken(challenge),
      userId: mfaChallenge.userId,
      challenge,
      purpose: 'authenticate',
      mfaChallengeHash: mfaTokenHash,
      expiresAt: now + this.config.webAuthnChallengeTtlSeconds * 1000,
      usedAt: null,
      createdAt: now,
    });
    return {
      challenge,
      rpId: this.config.webAuthnRpId,
      timeout: this.config.webAuthnTimeoutMs,
      allowCredentials: passkeys.map((passkey) => ({
        type: 'public-key',
        id: passkey.credentialId,
      })),
      userVerification: 'preferred',
    };
  }

  verifyPasskeyAuthentication(
    input: {
      mfaChallengeToken: string;
      credentialId: string;
      clientDataJSON: string;
      authenticatorData: string;
      signature: string;
    },
    requestId?: string
  ): PublicUser {
    const now = this.now();
    const mfaTokenHash = hashToken(input.mfaChallengeToken);
    const mfaChallenge = this.store.findMfaChallenge(mfaTokenHash);
    if (
      !mfaChallenge ||
      mfaChallenge.usedAt !== null ||
      now > mfaChallenge.expiresAt
    ) {
      throw new HttpError(
        400,
        'INVALID_MFA_CHALLENGE',
        'Invalid or expired MFA challenge'
      );
    }
    const user = this.store.findUserById(mfaChallenge.userId);
    if (!user) {
      throw new HttpError(400, 'INVALID_MFA_CHALLENGE', 'Invalid MFA challenge');
    }
    const passkey = this.store.findPasskey(input.credentialId);
    if (!passkey || passkey.userId !== user.id) {
      throw new HttpError(400, 'INVALID_PASSKEY', 'Invalid passkey');
    }
    let clientDataBytes: Buffer;
    let authenticatorDataBytes: Buffer;
    let signature: Buffer;
    try {
      clientDataBytes = decodeBase64UrlField(input.clientDataJSON);
      authenticatorDataBytes = decodeBase64UrlField(input.authenticatorData);
      signature = decodeBase64UrlField(input.signature);
    } catch {
      throw new HttpError(400, 'INVALID_PASSKEY', 'Invalid passkey payload');
    }
    let clientData;
    try {
      clientData = parseClientData(clientDataBytes, {
        type: 'webauthn.get',
        origin: this.config.webAuthnOrigin,
      });
    } catch {
      throw new HttpError(400, 'INVALID_PASSKEY', 'Invalid passkey client data');
    }
    const challenge = this.store.findPasskeyChallenge(
      hashToken(clientData.challenge)
    );
    if (
      !challenge ||
      challenge.purpose !== 'authenticate' ||
      challenge.userId !== user.id ||
      challenge.mfaChallengeHash !== mfaTokenHash ||
      challenge.usedAt !== null ||
      now > challenge.expiresAt ||
      challenge.challenge !== clientData.challenge
    ) {
      throw new HttpError(
        400,
        'INVALID_PASSKEY_CHALLENGE',
        'Invalid or expired passkey challenge'
      );
    }
    let authenticatorData;
    try {
      authenticatorData = parseAuthenticatorData(authenticatorDataBytes);
    } catch {
      throw new HttpError(
        400,
        'INVALID_PASSKEY',
        'Invalid authenticator data'
      );
    }
    if (!verifyRpIdHash(authenticatorData.rpIdHash, this.config.webAuthnRpId)) {
      throw new HttpError(400, 'INVALID_PASSKEY', 'Passkey RP ID mismatch');
    }
    if ((authenticatorData.flags & 0x01) === 0) {
      throw new HttpError(400, 'INVALID_PASSKEY', 'User presence required');
    }
    if (
      passkey.signCount > 0 &&
      authenticatorData.signCount <= passkey.signCount
    ) {
      throw new HttpError(
        400,
        'INVALID_PASSKEY',
        'Passkey sign count regression'
      );
    }
    let publicJwk: Record<string, unknown>;
    try {
      publicJwk = JSON.parse(passkey.publicKeyJwk) as Record<string, unknown>;
    } catch {
      throw new HttpError(400, 'INVALID_PASSKEY', 'Invalid stored public key');
    }
    if (
      !verifyAssertionSignature(
        publicJwk,
        authenticatorDataBytes,
        clientDataBytes,
        signature
      )
    ) {
      throw new HttpError(400, 'INVALID_PASSKEY', 'Invalid passkey signature');
    }
    this.store.transaction(() => {
      if (!this.store.consumePasskeyChallenge(challenge.tokenHash, now)) {
        throw new HttpError(
          400,
          'INVALID_PASSKEY_CHALLENGE',
          'Passkey challenge already used'
        );
      }
      if (!this.store.consumeMfaChallenge(mfaTokenHash, now)) {
        throw new HttpError(
          400,
          'INVALID_MFA_CHALLENGE',
          'MFA challenge already used'
        );
      }
      this.store.updatePasskeyUsage(
        passkey.credentialId,
        authenticatorData.signCount,
        now
      );
      this.audit({
        actorId: user.id,
        tenantId: null,
        action: 'auth.login',
        resourceType: 'user',
        resourceId: user.id,
        requestId: requestId ?? null,
      });
      this.audit({
        actorId: user.id,
        tenantId: null,
        action: 'auth.passkey.used',
        resourceType: 'passkey',
        resourceId: passkey.credentialId,
        requestId: requestId ?? null,
      });
    });
    return toPublicUser(user);
  }

  deleteAccount(
    userId: string,
    password: string,
    code?: string,
    requestId?: string
  ): { deleted: true } {
    const user = this.store.findUserById(userId);
    if (!user) {
      throw new HttpError(404, 'NOT_FOUND', 'User not found');
    }
    if (!verifyPassword(password, user.passwordHash)) {
      throw new HttpError(401, 'INVALID_CREDENTIALS', 'Invalid credentials');
    }
    const totp = this.store.findTotp(user.id);
    if (totp && totp.confirmedAt !== null) {
      if (!code || !this.verifyMfaCode(user.id, code.trim())) {
        throw new HttpError(401, 'INVALID_MFA_CODE', 'Invalid MFA code');
      }
    }
    const memberships = this.store.listTenantsForUser(userId);
    const soloTenantIds: string[] = [];
    for (const membership of memberships) {
      if (membership.role !== 'owner') continue;
      const members = this.store.listMembers(membership.id);
      if (members.length === 1) {
        soloTenantIds.push(membership.id);
        continue;
      }
      const hasOtherOwner = members.some(
        (member) => member.role === 'owner' && member.userId !== userId
      );
      if (!hasOtherOwner) {
        throw new HttpError(
          409,
          'TENANT_OWNERSHIP_CONFLICT',
          'Transfer ownership or remove members before deleting the account'
        );
      }
    }
    this.store.transaction(() => {
      for (const tenantId of soloTenantIds) {
        this.store.deleteTenantData(tenantId);
      }
      this.store.deleteUserData(userId);
      this.audit({
        actorId: userId,
        tenantId: null,
        action: 'user.delete',
        resourceType: 'user',
        resourceId: userId,
        requestId: requestId ?? null,
      });
    });
    return { deleted: true };
  }

  getPasskeyLoginOptions(emailInput: string): {
    challenge: string;
    rpId: string;
    timeout: number;
    allowCredentials: Array<{ type: 'public-key'; id: string }>;
    userVerification: 'preferred';
  } {
    const email = normalizeEmail(emailInput);
    const user = this.store.findUserByEmail(email);
    const passkeys = user ? this.store.listPasskeys(user.id) : [];
    const challenge = randomToken(32);
    if (user && passkeys.length > 0) {
      const now = this.now();
      this.store.insertPasskeyChallenge({
        tokenHash: hashToken(challenge),
        userId: user.id,
        challenge,
        purpose: 'authenticate',
        mfaChallengeHash: null,
        expiresAt: now + this.config.webAuthnChallengeTtlSeconds * 1000,
        usedAt: null,
        createdAt: now,
      });
      return {
        challenge,
        rpId: this.config.webAuthnRpId,
        timeout: this.config.webAuthnTimeoutMs,
        allowCredentials: passkeys.map((passkey) => ({
          type: 'public-key',
          id: passkey.credentialId,
        })),
        userVerification: 'preferred',
      };
    }
    return {
      challenge,
      rpId: this.config.webAuthnRpId,
      timeout: this.config.webAuthnTimeoutMs,
      allowCredentials: [],
      userVerification: 'preferred',
    };
  }

  verifyPasskeyLogin(
    input: {
      credentialId: string;
      clientDataJSON: string;
      authenticatorData: string;
      signature: string;
    },
    requestId?: string
  ): PublicUser {
    const now = this.now();
    let clientDataBytes: Buffer;
    let authenticatorDataBytes: Buffer;
    let signature: Buffer;
    try {
      clientDataBytes = decodeBase64UrlField(input.clientDataJSON);
      authenticatorDataBytes = decodeBase64UrlField(input.authenticatorData);
      signature = decodeBase64UrlField(input.signature);
    } catch {
      throw new HttpError(400, 'INVALID_PASSKEY', 'Invalid passkey payload');
    }
    let clientData;
    try {
      clientData = parseClientData(clientDataBytes, {
        type: 'webauthn.get',
        origin: this.config.webAuthnOrigin,
      });
    } catch {
      throw new HttpError(400, 'INVALID_PASSKEY', 'Invalid passkey client data');
    }
    const challenge = this.store.findPasskeyChallenge(
      hashToken(clientData.challenge)
    );
    if (
      !challenge ||
      challenge.purpose !== 'authenticate' ||
      challenge.mfaChallengeHash !== null ||
      challenge.usedAt !== null ||
      now > challenge.expiresAt ||
      challenge.challenge !== clientData.challenge
    ) {
      throw new HttpError(
        400,
        'INVALID_PASSKEY_CHALLENGE',
        'Invalid or expired passkey challenge'
      );
    }
    const user = this.store.findUserById(challenge.userId);
    if (!user) {
      throw new HttpError(
        400,
        'INVALID_PASSKEY_CHALLENGE',
        'Invalid passkey challenge'
      );
    }
    const passkey = this.store.findPasskey(input.credentialId);
    if (!passkey || passkey.userId !== user.id) {
      throw new HttpError(400, 'INVALID_PASSKEY', 'Invalid passkey');
    }
    let authenticatorData;
    try {
      authenticatorData = parseAuthenticatorData(authenticatorDataBytes);
    } catch {
      throw new HttpError(
        400,
        'INVALID_PASSKEY',
        'Invalid authenticator data'
      );
    }
    if (!verifyRpIdHash(authenticatorData.rpIdHash, this.config.webAuthnRpId)) {
      throw new HttpError(400, 'INVALID_PASSKEY', 'Passkey RP ID mismatch');
    }
    if ((authenticatorData.flags & 0x01) === 0) {
      throw new HttpError(400, 'INVALID_PASSKEY', 'User presence required');
    }
    if (
      passkey.signCount > 0 &&
      authenticatorData.signCount <= passkey.signCount
    ) {
      throw new HttpError(
        400,
        'INVALID_PASSKEY',
        'Passkey sign count regression'
      );
    }
    let publicJwk: Record<string, unknown>;
    try {
      publicJwk = JSON.parse(passkey.publicKeyJwk) as Record<string, unknown>;
    } catch {
      throw new HttpError(400, 'INVALID_PASSKEY', 'Invalid stored public key');
    }
    if (
      !verifyAssertionSignature(
        publicJwk,
        authenticatorDataBytes,
        clientDataBytes,
        signature
      )
    ) {
      throw new HttpError(400, 'INVALID_PASSKEY', 'Invalid passkey signature');
    }
    this.store.transaction(() => {
      if (!this.store.consumePasskeyChallenge(challenge.tokenHash, now)) {
        throw new HttpError(
          400,
          'INVALID_PASSKEY_CHALLENGE',
          'Passkey challenge already used'
        );
      }
      this.store.updatePasskeyUsage(
        passkey.credentialId,
        authenticatorData.signCount,
        now
      );
      this.audit({
        actorId: user.id,
        tenantId: null,
        action: 'auth.login',
        resourceType: 'user',
        resourceId: user.id,
        requestId: requestId ?? null,
      });
      this.audit({
        actorId: user.id,
        tenantId: null,
        action: 'auth.passkey.used',
        resourceType: 'passkey',
        resourceId: passkey.credentialId,
        requestId: requestId ?? null,
      });
    });
    return toPublicUser(user);
  }

  createWebSession(userId: string): {
    token: string;
    expiresAt: number;
    csrfToken: string;
  } {
    const user = this.store.findUserById(userId);
    if (!user) {
      throw new HttpError(404, 'NOT_FOUND', 'User not found');
    }
    const now = this.now();
    const token = randomToken(32);
    const csrfToken = randomToken(32);
    const expiresAt = now + this.config.webSessionTtlSeconds * 1000;
    this.store.insertWebSession({
      tokenHash: hashToken(token),
      userId,
      csrfTokenHash: hashToken(csrfToken),
      createdAt: now,
      expiresAt,
    });
    return { token, expiresAt, csrfToken };
  }

  verifyWebSessionCsrf(token: string, csrfToken: string): boolean {
    if (!token || !csrfToken) return false;
    const record = this.store.findWebSession(hashToken(token));
    if (!record || record.revokedAt !== null || this.now() > record.expiresAt) {
      return false;
    }
    return timingSafeStringEqual(record.csrfTokenHash, hashToken(csrfToken));
  }

  authenticateWebSession(token: string): PublicUser {
    if (!token) {
      throw new HttpError(401, 'UNAUTHENTICATED', 'Authentication required');
    }
    const record = this.store.findWebSession(hashToken(token));
    if (!record || record.revokedAt !== null || this.now() > record.expiresAt) {
      throw new HttpError(401, 'UNAUTHENTICATED', 'Invalid web session');
    }
    const user = this.store.findUserById(record.userId);
    if (!user) {
      throw new HttpError(401, 'UNAUTHENTICATED', 'Invalid web session');
    }
    return toPublicUser(user);
  }

  revokeWebSession(token: string): void {
    if (!token) return;
    this.store.revokeWebSession(hashToken(token), this.now());
  }

  private createEmailToken(input: {
    userId: string;
    email: string;
    purpose: 'verify' | 'reset';
    ttlSeconds: number;
    now: number;
  }): { token: string; expiresAt: number } {
    const token = randomToken(32);
    const expiresAt = input.now + input.ttlSeconds * 1000;
    this.store.insertEmailToken({
      tokenHash: hashToken(token),
      userId: input.userId,
      email: input.email,
      purpose: input.purpose,
      expiresAt,
      usedAt: null,
      createdAt: input.now,
    });
    return { token, expiresAt };
  }

  createEmailVerification(
    userId: string,
    requestId?: string
  ): { alreadyVerified: boolean; token?: string; expiresAt?: number } {
    const user = this.store.findUserById(userId);
    if (!user) {
      throw new HttpError(404, 'NOT_FOUND', 'User not found');
    }
    if (user.emailVerified) return { alreadyVerified: true };
    const now = this.now();
    const created = this.createEmailToken({
      userId: user.id,
      email: user.email,
      purpose: 'verify',
      ttlSeconds: this.config.emailVerificationTtlSeconds,
      now,
    });
    this.audit({
      actorId: user.id,
      tenantId: null,
      action: 'user.email.verify.request',
      resourceType: 'user',
      resourceId: user.id,
      requestId: requestId ?? null,
    });
    return {
      alreadyVerified: false,
      token: created.token,
      expiresAt: created.expiresAt,
    };
  }

  revokeEmailToken(token: string): void {
    if (!token) return;
    this.store.deleteEmailToken(hashToken(token));
  }

  verifyEmail(token: string, requestId?: string): PublicUser {
    const now = this.now();
    const record = this.store.findEmailToken(hashToken(token));
    if (
      !record ||
      record.purpose !== 'verify' ||
      record.usedAt !== null ||
      now > record.expiresAt
    ) {
      throw new HttpError(
        400,
        'INVALID_TOKEN',
        'Invalid or expired verification token'
      );
    }
    const user = this.store.findUserById(record.userId);
    if (!user || normalizeEmail(user.email) !== normalizeEmail(record.email)) {
      throw new HttpError(400, 'INVALID_TOKEN', 'Invalid verification token');
    }
    this.store.transaction(() => {
      if (!this.store.consumeEmailToken(record.tokenHash, 'verify', now)) {
        throw new HttpError(400, 'INVALID_TOKEN', 'Verification token already used');
      }
      this.store.setEmailVerified(user.id, now);
      this.audit({
        actorId: user.id,
        tenantId: null,
        action: 'user.email.verified',
        resourceType: 'user',
        resourceId: user.id,
        requestId: requestId ?? null,
      });
    });
    const updated = this.store.findUserById(user.id);
    if (!updated) {
      throw new HttpError(404, 'NOT_FOUND', 'User not found');
    }
    return toPublicUser(updated);
  }

  createPasswordReset(
    emailInput: string,
    requestId?: string
  ): { token: string; expiresAt: number; user: PublicUser } | null {
    const email = normalizeEmail(emailInput);
    const user = this.store.findUserByEmail(email);
    if (!user) return null;
    const now = this.now();
    const created = this.createEmailToken({
      userId: user.id,
      email: user.email,
      purpose: 'reset',
      ttlSeconds: this.config.passwordResetTtlSeconds,
      now,
    });
    this.audit({
      actorId: user.id,
      tenantId: null,
      action: 'user.password.reset.request',
      resourceType: 'user',
      resourceId: user.id,
      requestId: requestId ?? null,
    });
    return {
      token: created.token,
      expiresAt: created.expiresAt,
      user: toPublicUser(user),
    };
  }

  changePassword(
    userId: string,
    currentPassword: string,
    newPassword: string,
    requestId?: string
  ): { changed: true } {
    const user = this.store.findUserById(userId);
    if (!user) {
      throw new HttpError(404, 'NOT_FOUND', 'User not found');
    }
    if (
      typeof newPassword !== 'string' ||
      newPassword.length < 8
    ) {
      throw new HttpError(
        400,
        'VALIDATION_FAILED',
        'Password must be at least 8 characters'
      );
    }
    if (!verifyPassword(currentPassword, user.passwordHash)) {
      throw new HttpError(
        401,
        'INVALID_CREDENTIALS',
        'Invalid current password'
      );
    }
    const passwordHash = hashPassword(newPassword);
    const now = this.now();
    this.store.transaction(() => {
      this.store.updateUserPassword(user.id, passwordHash);
      this.store.revokeAllUserSessions(user.id, now);
      this.store.revokeAllUserWebSessions(user.id, now);
      this.audit({
        actorId: user.id,
        tenantId: null,
        action: 'user.password.change',
        resourceType: 'user',
        resourceId: user.id,
        requestId: requestId ?? null,
      });
    });
    return { changed: true };
  }

  resetPassword(
    token: string,
    newPassword: string,
    requestId?: string
  ): PublicUser {
    if (typeof newPassword !== 'string' || newPassword.length < 8) {
      throw new HttpError(
        400,
        'VALIDATION_FAILED',
        'Password must be at least 8 characters'
      );
    }
    const now = this.now();
    const record = this.store.findEmailToken(hashToken(token));
    if (
      !record ||
      record.purpose !== 'reset' ||
      record.usedAt !== null ||
      now > record.expiresAt
    ) {
      throw new HttpError(400, 'INVALID_TOKEN', 'Invalid or expired reset token');
    }
    const user = this.store.findUserById(record.userId);
    if (!user || normalizeEmail(user.email) !== normalizeEmail(record.email)) {
      throw new HttpError(400, 'INVALID_TOKEN', 'Invalid reset token');
    }
    const passwordHash = hashPassword(newPassword);
    this.store.transaction(() => {
      if (!this.store.consumeEmailToken(record.tokenHash, 'reset', now)) {
        throw new HttpError(400, 'INVALID_TOKEN', 'Reset token already used');
      }
      this.store.updateUserPassword(user.id, passwordHash);
      this.store.revokeAllUserSessions(user.id, now);
      this.audit({
        actorId: user.id,
        tenantId: null,
        action: 'user.password.reset',
        resourceType: 'user',
        resourceId: user.id,
        requestId: requestId ?? null,
      });
    });
    const updated = this.store.findUserById(user.id);
    if (!updated) {
      throw new HttpError(404, 'NOT_FOUND', 'User not found');
    }
    return toPublicUser(updated);
  }

  issueAuthorizationCode(input: IssueAuthorizationCodeInput): {
    code: string;
    tenantId: string;
  } {
    const client = this.getClient(input.clientId);
    this.validateRedirectUri(client, input.redirectUri);
    if (!input.codeChallenge) {
      throw new HttpError(400, 'VALIDATION_FAILED', 'Missing PKCE code challenge');
    }
    const scope = this.normalizeScopes(client, input.scope);
    if (
      scope.includes('openid') &&
      (!input.nonce || input.nonce.trim().length === 0)
    ) {
      throw new HttpError(400, 'invalid_request', 'Missing nonce');
    }
    const user = this.store.findUserById(input.userId);
    if (!user) {
      throw new HttpError(404, 'NOT_FOUND', 'User not found');
    }
    const tenantId = this.resolveTenant(user.id, input.tenantId);
    const now = this.now();
    const code = randomToken(32);
    const record: AuthCodeRecord = {
      codeHash: hashToken(code),
      clientId: client.clientId,
      userId: user.id,
      redirectUri: input.redirectUri,
      codeChallenge: input.codeChallenge,
      scope: scope.join(' '),
      nonce: input.nonce ?? null,
      tenantId,
      expiresAt: now + this.config.authCodeTtlSeconds * 1000,
      usedAt: null,
      createdAt: now,
    };
    this.store.insertAuthCode(record);
    return { code, tenantId };
  }

  exchangeAuthorizationCode(input: {
    code: string;
    clientId: string;
    redirectUri: string;
    codeVerifier: string;
    clientSecret?: string;
    requestId?: string;
  }): TokenResponse {
    const client = this.getClient(input.clientId);
    this.verifyClientSecret(client, input.clientSecret);
    const codeHash = hashToken(input.code);
    const record = this.store.findAuthCode(codeHash);
    const now = this.now();
    if (
      !record ||
      record.usedAt !== null ||
      record.expiresAt < now ||
      record.clientId !== client.clientId ||
      record.redirectUri !== input.redirectUri
    ) {
      throw new HttpError(400, 'invalid_grant', 'Invalid authorization code');
    }
    if (!verifyPkce(input.codeVerifier, record.codeChallenge)) {
      throw new HttpError(400, 'invalid_grant', 'PKCE verification failed');
    }
    if (!this.tenants.getMembership(record.tenantId, record.userId)) {
      throw new HttpError(400, 'invalid_grant', 'Tenant membership is no longer active');
    }
    const sessionId = newId('session');
    const tokens = this.store.transaction(() => {
      if (!this.store.markAuthCodeUsed(codeHash, now)) {
        throw new HttpError(400, 'invalid_grant', 'Authorization code already used');
      }
      this.store.insertSession({
        id: sessionId,
        userId: record.userId,
        clientId: client.clientId,
        activeTenantId: record.tenantId,
        createdAt: now,
      });
      return this.issueTokens({
        userId: record.userId,
        clientId: client.clientId,
        tenantId: record.tenantId,
        sessionId,
        scope: record.scope,
        nonce: record.nonce,
        now,
      });
    });
    this.audit({
      actorId: record.userId,
      tenantId: record.tenantId,
      action: 'auth.token.issue',
      resourceType: 'session',
      resourceId: sessionId,
      clientId: client.clientId,
      requestId: input.requestId ?? null,
    });
    return tokens;
  }

  refreshToken(input: {
    refreshToken: string;
    clientId: string;
    clientSecret?: string;
    requestId?: string;
  }): TokenResponse {
    const client = this.getClient(input.clientId);
    this.verifyClientSecret(client, input.clientSecret);
    const tokenHash = hashToken(input.refreshToken);
    const record = this.store.findRefreshToken(tokenHash);
    const now = this.now();
    if (!record || record.clientId !== client.clientId) {
      throw new HttpError(400, 'invalid_grant', 'Invalid refresh token');
    }
    if (record.replacedByHash !== null) {
      this.store.revokeRefreshFamilyAndSession(
        record.familyId,
        record.sessionId,
        now
      );
      this.audit({
        actorId: record.userId,
        tenantId: record.tenantId,
        action: 'token.reuse_detected',
        resourceType: 'session',
        resourceId: record.sessionId,
        result: 'failure',
        clientId: client.clientId,
        reasonCode: 'REFRESH_TOKEN_REUSE',
        requestId: input.requestId ?? null,
      });
      throw new HttpError(400, 'invalid_grant', 'Refresh token reuse detected');
    }
    if (record.revokedAt !== null) {
      throw new HttpError(400, 'invalid_grant', 'Refresh token revoked');
    }
    if (now > record.expiresAt || now > record.absoluteExpiresAt) {
      this.store.revokeRefreshFamilyAndSession(
        record.familyId,
        record.sessionId,
        now
      );
      throw new HttpError(400, 'invalid_grant', 'Refresh token expired');
    }
    const session = this.store.findSessionById(record.sessionId);
    if (
      !session ||
      session.revokedAt !== null ||
      session.userId !== record.userId ||
      session.activeTenantId !== record.tenantId ||
      !this.tenants.getMembership(record.tenantId, record.userId)
    ) {
      this.store.revokeRefreshFamilyAndSession(
        record.familyId,
        record.sessionId,
        now
      );
      throw new HttpError(400, 'invalid_grant', 'Session or membership is no longer active');
    }

    let tokens: TokenResponse;
    try {
      tokens = this.store.transaction(() =>
        this.issueTokens({
          userId: record.userId,
          clientId: record.clientId,
          tenantId: record.tenantId,
          sessionId: record.sessionId,
          scope: record.scope,
          nonce: null,
          now,
          rotateFromHash: tokenHash,
          refreshFamilyId: record.familyId,
          refreshAbsoluteExpiresAt: record.absoluteExpiresAt,
        })
      );
    } catch (error) {
      if (error instanceof HttpError && error.reasonCode === 'REFRESH_TOKEN_REUSE') {
        this.store.revokeRefreshFamilyAndSession(
          record.familyId,
          record.sessionId,
          now
        );
        this.audit({
          actorId: record.userId,
          tenantId: record.tenantId,
          action: 'token.reuse_detected',
          resourceType: 'session',
          resourceId: record.sessionId,
          result: 'failure',
          clientId: client.clientId,
          reasonCode: 'REFRESH_TOKEN_REUSE',
          requestId: input.requestId ?? null,
        });
        throw error;
      }
      if (error instanceof HttpError) throw error;
      throw new HttpError(500, 'INTERNAL_ERROR', 'Token rotation failed');
    }
    this.audit({
      actorId: record.userId,
      tenantId: record.tenantId,
      action: 'auth.token.refresh',
      resourceType: 'session',
      resourceId: record.sessionId,
      clientId: client.clientId,
      requestId: input.requestId ?? null,
    });
    return tokens;
  }

  switchTenant(input: {
    refreshToken: string;
    clientId: string;
    tenantId: string;
    clientSecret?: string;
    requestId?: string;
  }): TokenResponse {
    const client = this.getClient(input.clientId);
    this.verifyClientSecret(client, input.clientSecret);
    const tokenHash = hashToken(input.refreshToken);
    const record = this.store.findRefreshToken(tokenHash);
    const now = this.now();
    if (!record || record.clientId !== client.clientId) {
      throw new HttpError(400, 'invalid_grant', 'Invalid refresh token');
    }
    if (record.replacedByHash !== null) {
      this.store.revokeRefreshFamilyAndSession(
        record.familyId,
        record.sessionId,
        now
      );
      throw new HttpError(400, 'invalid_grant', 'Refresh token reuse detected');
    }
    if (
      record.revokedAt !== null ||
      now > record.expiresAt ||
      now > record.absoluteExpiresAt
    ) {
      throw new HttpError(400, 'invalid_grant', 'Refresh token is not active');
    }
    const session = this.store.findSessionById(record.sessionId);
    if (
      !session ||
      session.revokedAt !== null ||
      session.userId !== record.userId ||
      !this.tenants.getMembership(record.tenantId, record.userId)
    ) {
      this.store.revokeRefreshFamilyAndSession(
        record.familyId,
        record.sessionId,
        now
      );
      throw new HttpError(400, 'invalid_grant', 'Session is not active');
    }
    const targetMembership = this.tenants.getMembership(
      input.tenantId,
      record.userId
    );
    if (!targetMembership) {
      throw new HttpError(403, 'TENANT_FORBIDDEN', 'Tenant access denied');
    }
    let tokens: TokenResponse;
    try {
      tokens = this.store.transaction(() => {
        this.store.updateSessionTenant(record.sessionId, input.tenantId);
        return this.issueTokens({
          userId: record.userId,
          clientId: record.clientId,
          tenantId: input.tenantId,
          sessionId: record.sessionId,
          scope: record.scope,
          nonce: null,
          now,
          rotateFromHash: tokenHash,
          refreshFamilyId: record.familyId,
          refreshAbsoluteExpiresAt: record.absoluteExpiresAt,
        });
      });
    } catch (error) {
      if (error instanceof HttpError && error.reasonCode === 'REFRESH_TOKEN_REUSE') {
        this.store.revokeRefreshFamilyAndSession(
          record.familyId,
          record.sessionId,
          now
        );
        this.audit({
          actorId: record.userId,
          tenantId: record.tenantId,
          action: 'token.reuse_detected',
          resourceType: 'session',
          resourceId: record.sessionId,
          result: 'failure',
          clientId: client.clientId,
          reasonCode: 'REFRESH_TOKEN_REUSE',
          requestId: input.requestId ?? null,
        });
        throw error;
      }
      if (error instanceof HttpError) throw error;
      throw new HttpError(500, 'INTERNAL_ERROR', 'Tenant switch failed');
    }
    this.audit({
      actorId: record.userId,
      tenantId: input.tenantId,
      action: 'tenant.switch',
      resourceType: 'session',
      resourceId: record.sessionId,
      clientId: client.clientId,
      requestId: input.requestId ?? null,
    });
    return tokens;
  }

  listSessions(userId: string): Array<{
    id: string;
    clientId: string;
    activeTenantId: string;
    createdAt: number;
    revokedAt: number | null;
  }> {
    return this.store.listSessionsByUser(userId).map((session) => ({
      id: session.id,
      clientId: session.clientId,
      activeTenantId: session.activeTenantId,
      createdAt: session.createdAt,
      revokedAt: session.revokedAt,
    }));
  }

  revokeSession(
    userId: string,
    sessionId: string,
    requestId?: string
  ): { revoked: true } {
    const session = this.store.findSessionById(sessionId);
    if (!session || session.userId !== userId) {
      throw new HttpError(404, 'NOT_FOUND', 'Session not found');
    }
    const now = this.now();
    this.store.transaction(() => {
      this.store.revokeRefreshTokensBySession(sessionId, now);
      this.store.revokeSession(sessionId, now);
      this.audit({
        actorId: userId,
        tenantId: session.activeTenantId,
        action: 'auth.session.revoke',
        resourceType: 'session',
        resourceId: sessionId,
        requestId: requestId ?? null,
      });
    });
    return { revoked: true };
  }

  revokeAllSessions(userId: string, requestId?: string): number {
    const revoked = this.store.revokeAllUserSessions(userId, this.now());
    this.audit({
      actorId: userId,
      tenantId: null,
      action: 'auth.sessions.revoke_all',
      resourceType: 'user',
      resourceId: userId,
      requestId: requestId ?? null,
    });
    return revoked;
  }

  revokeToken(input: {
    token: string;
    clientId?: string;
    clientSecret?: string;
    requestId?: string;
  }): void {
    const now = this.now();
    const client = input.clientId ? this.getClient(input.clientId) : null;
    if (client) this.verifyClientSecret(client, input.clientSecret);

    if (input.token.split('.').length === 3) {
      try {
        const payload = this.keyRing.verify(input.token, {
          issuer: this.config.issuer,
          audience: this.config.audience,
          clockSkewSeconds: this.config.clockSkewSeconds,
        });
        if (typeof payload.jti === 'string' && typeof payload.exp === 'number') {
          this.store.revokeJti(payload.jti, payload.exp * 1000);
          this.audit({
            actorId: typeof payload.sub === 'string' ? payload.sub : 'anonymous',
            tenantId: typeof payload.tid === 'string' ? payload.tid : null,
            action: 'auth.token.revoke',
            resourceType: 'token',
            resourceId: payload.jti,
            clientId: typeof payload.client_id === 'string' ? payload.client_id : null,
            requestId: input.requestId ?? null,
          });
        }
      } catch {
        // RFC 7009：无效/已过期 token 的撤销请求不泄露状态。
      }
      return;
    }

    const record = this.store.findRefreshToken(hashToken(input.token));
    if (!record) return;
    if (input.clientId && record.clientId !== input.clientId) return;
    this.store.revokeRefreshFamilyAndSession(record.familyId, record.sessionId, now);
    this.audit({
      actorId: record.userId,
      tenantId: record.tenantId,
      action: 'auth.token.revoke',
      resourceType: 'session',
      resourceId: record.sessionId,
      clientId: record.clientId,
      requestId: input.requestId ?? null,
    });
  }

  verifyAccessToken(token: string): AccessTokenPrincipal {
    const payload = this.keyRing.verify(token, {
      issuer: this.config.issuer,
      audience: this.config.audience,
      clockSkewSeconds: this.config.clockSkewSeconds,
    });
    if (
      typeof payload.sub !== 'string' ||
      typeof payload.tid !== 'string' ||
      typeof payload.sid !== 'string' ||
      typeof payload.client_id !== 'string' ||
      typeof payload.jti !== 'string' ||
      payload.jti.length === 0
    ) {
      throw new HttpError(401, 'UNAUTHENTICATED', 'Access token missing required claims');
    }
    if (this.store.isJtiRevoked(payload.jti)) {
      throw new HttpError(401, 'UNAUTHENTICATED', 'Token revoked');
    }
    const session = this.store.findSessionById(payload.sid);
    if (
      !session ||
      session.revokedAt !== null ||
      session.userId !== payload.sub ||
      session.activeTenantId !== payload.tid ||
      session.clientId !== payload.client_id
    ) {
      throw new HttpError(401, 'UNAUTHENTICATED', 'Session is not active');
    }
    const membership = this.tenants.getMembership(payload.tid, payload.sub);
    if (!membership) {
      throw new HttpError(401, 'UNAUTHENTICATED', 'Tenant membership is not active');
    }
    const scope =
      typeof payload.scope === 'string'
        ? payload.scope.split(/\s+/).filter(Boolean)
        : [];
    return {
      userId: payload.sub,
      tenantId: payload.tid,
      sessionId: payload.sid,
      clientId: payload.client_id,
      scope,
      jti: typeof payload.jti === 'string' ? payload.jti : '',
      role: membership.role,
    };
  }

  startDeviceAuthorization(input: {
    clientId: string;
    scope?: string;
    clientSecret?: string;
  }): DeviceAuthorizationResponse {
    const client = this.getClient(input.clientId);
    this.verifyClientSecret(client, input.clientSecret);
    const scope = this.normalizeScopes(client, input.scope);
    const now = this.now();
    const deviceCode = randomToken(32);
    let userCode = generateUserCode();
    while (this.store.findDeviceCodeByUserCode(userCode)) {
      userCode = generateUserCode();
    }
    const record: DeviceCodeRecord = {
      deviceCodeHash: hashToken(deviceCode),
      userCode,
      clientId: client.clientId,
      scope: scope.join(' '),
      intervalSeconds: this.config.devicePollIntervalSeconds,
      expiresAt: now + this.config.deviceCodeTtlSeconds * 1000,
      createdAt: now,
      approvedBy: null,
      approvedAt: null,
      deniedAt: null,
      usedAt: null,
      lastPolledAt: null,
      tenantId: null,
    };
    this.store.insertDeviceCode(record);
    return {
      device_code: deviceCode,
      user_code: userCode,
      verification_uri: `${this.config.issuer}/device`,
      interval: this.config.devicePollIntervalSeconds,
      expires_in: this.config.deviceCodeTtlSeconds,
    };
  }

  approveDeviceAuthorization(input: {
    userCode: string;
    userId: string;
    tenantId?: string;
    requestId?: string;
  }): { status: 'approved'; tenantId: string } {
    const userCode = input.userCode.trim().toUpperCase();
    const record = this.store.findDeviceCodeByUserCode(userCode);
    const now = this.now();
    if (!record) {
      throw new HttpError(400, 'INVALID_DEVICE_CODE', 'Invalid device code');
    }
    if (now > record.expiresAt) {
      throw new HttpError(400, 'expired_token', 'Device code expired');
    }
    if (
      record.approvedAt !== null ||
      record.deniedAt !== null ||
      record.usedAt !== null
    ) {
      throw new HttpError(400, 'INVALID_DEVICE_CODE', 'Device code is no longer pending');
    }
    const user = this.store.findUserById(input.userId);
    if (!user) {
      throw new HttpError(404, 'NOT_FOUND', 'User not found');
    }
    const tenantId = this.resolveTenant(user.id, input.tenantId);
    const approved = this.store.approveDeviceCode(
      record.deviceCodeHash,
      user.id,
      tenantId,
      now
    );
    if (!approved) {
      throw new HttpError(400, 'INVALID_DEVICE_CODE', 'Device code is no longer pending');
    }
    this.audit({
      actorId: user.id,
      tenantId,
      action: 'device.approve',
      resourceType: 'device_code',
      resourceId: null,
      clientId: record.clientId,
      requestId: input.requestId ?? null,
    });
    return { status: 'approved', tenantId };
  }

  denyDeviceAuthorization(input: {
    userCode: string;
    userId: string;
    requestId?: string;
  }): void {
    const userCode = input.userCode.trim().toUpperCase();
    const record = this.store.findDeviceCodeByUserCode(userCode);
    const now = this.now();
    if (!record) {
      throw new HttpError(400, 'INVALID_DEVICE_CODE', 'Invalid device code');
    }
    if (now > record.expiresAt) {
      throw new HttpError(400, 'expired_token', 'Device code expired');
    }
    if (
      record.approvedAt !== null ||
      record.deniedAt !== null ||
      record.usedAt !== null
    ) {
      throw new HttpError(400, 'INVALID_DEVICE_CODE', 'Device code is no longer pending');
    }
    const user = this.store.findUserById(input.userId);
    if (!user) {
      throw new HttpError(404, 'NOT_FOUND', 'User not found');
    }
    const denied = this.store.denyDeviceCode(record.deviceCodeHash, now);
    if (!denied) {
      throw new HttpError(400, 'INVALID_DEVICE_CODE', 'Device code is no longer pending');
    }
    this.audit({
      actorId: user.id,
      tenantId: record.tenantId,
      action: 'device.deny',
      resourceType: 'device_code',
      resourceId: null,
      clientId: record.clientId,
      requestId: input.requestId ?? null,
    });
  }

  pollDeviceToken(input: {
    deviceCode: string;
    clientId: string;
    clientSecret?: string;
    requestId?: string;
  }): TokenResponse {
    const client = this.getClient(input.clientId);
    this.verifyClientSecret(client, input.clientSecret);
    const tokenHash = hashToken(input.deviceCode);
    const record = this.store.findDeviceCodeByHash(tokenHash);
    const now = this.now();
    if (!record || record.clientId !== client.clientId) {
      throw new HttpError(400, 'invalid_grant', 'Invalid device code');
    }
    if (record.usedAt !== null) {
      throw new HttpError(400, 'invalid_grant', 'Device code already used');
    }
    if (record.deniedAt !== null) {
      throw new HttpError(400, 'access_denied', 'Device authorization denied');
    }
    if (now > record.expiresAt) {
      throw new HttpError(400, 'expired_token', 'Device code expired');
    }
    const approvedBy = record.approvedBy;
    const approvedAt = record.approvedAt;
    const approvedTenantId = record.tenantId;
    if (approvedBy === null || approvedAt === null || approvedTenantId === null) {
      if (
        record.lastPolledAt !== null &&
        now - record.lastPolledAt < record.intervalSeconds * 1000
      ) {
        this.store.updateDevicePolledAt(tokenHash, now);
        throw new HttpError(400, 'slow_down', 'Polling too frequently');
      }
      this.store.updateDevicePolledAt(tokenHash, now);
      throw new HttpError(400, 'authorization_pending', 'Authorization pending');
    }
    if (!this.tenants.getMembership(approvedTenantId, approvedBy)) {
      throw new HttpError(400, 'invalid_grant', 'Tenant membership is no longer active');
    }
    const sessionId = newId('session');
    const tokens = this.store.transaction(() => {
      if (!this.store.consumeDeviceCode(tokenHash, now)) {
        throw new HttpError(400, 'invalid_grant', 'Device code already used');
      }
      this.store.insertSession({
        id: sessionId,
        userId: approvedBy,
        clientId: client.clientId,
        activeTenantId: approvedTenantId,
        createdAt: now,
      });
      return this.issueTokens({
        userId: approvedBy,
        clientId: client.clientId,
        tenantId: approvedTenantId,
        sessionId,
        scope: record.scope,
        nonce: null,
        now,
      });
    });
    this.audit({
      actorId: approvedBy,
      tenantId: approvedTenantId,
      action: 'device.token.issue',
      resourceType: 'session',
      resourceId: sessionId,
      clientId: client.clientId,
      requestId: input.requestId ?? null,
    });
    return tokens;
  }
}
