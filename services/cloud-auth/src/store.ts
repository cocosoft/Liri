import { Database } from 'bun:sqlite';
import { sha256Hex } from './crypto';
import type {
  AuditEventInput,
  AuthCodeRecord,
  DeviceCodeRecord,
  EmailTokenPurpose,
  EmailTokenRecord,
  InvitationRecord,
  MfaChallengeRecord,
  MembershipRecord,
  BillingInvoiceRecord,
  BillingRefundRecord,
  CloudSessionRecord,
  AdminTenantRecord,
  AdminUserRecord,
  MembershipRole,
  PasskeyChallengeRecord,
  PasskeyRecord,
  TenantQuotaRecord,
  UsageEventRecord,
  WorkspaceRecord,
  RefreshTokenRecord,
  TenantRecord,
  TotpRecord,
  UserRecord,
} from './types';

export interface SessionRecord {
  id: string;
  userId: string;
  clientId: string;
  activeTenantId: string;
  createdAt: number;
  revokedAt: number | null;
}

export interface WebSessionRecord {
  tokenHash: string;
  userId: string;
  csrfTokenHash: string;
  createdAt: number;
  expiresAt: number;
  revokedAt: number | null;
}

export interface MemberView {
  userId: string;
  email: string;
  name: string;
  role: MembershipRole;
  createdAt: number;
}

export interface TenantWithRole extends TenantRecord {
  role: MembershipRole;
}

export interface EmailOutboxRecord {
  id: string;
  payloadEncrypted: string;
  attempts: number;
  nextAttemptAt: number;
  status: 'pending' | 'delivered' | 'failed';
  lastError: string | null;
  createdAt: number;
  deliveredAt: number | null;
}

export interface IdempotencyRecord {
  scope: string;
  key: string;
  requestHash: string;
  statusCode: number;
  responseBody: string;
  createdAt: number;
  expiresAt: number;
}

export interface AuditEventExport extends AuditEventInput {
  prevHash: string | null;
  eventHash: string;
}

export interface AuditEventWithSeq extends AuditEventExport {
  seq: number;
}

function mapUserRow(row: unknown): UserRecord | null {
  if (!row || typeof row !== 'object') return null;
  const value = row as Record<string, unknown>;
  return {
    id: String(value.id),
    email: String(value.email),
    passwordHash: String(value.passwordHash),
    name: String(value.name),
    createdAt: Number(value.createdAt),
    emailVerified: Boolean(value.emailVerified),
    emailVerifiedAt:
      value.emailVerifiedAt === null || value.emailVerifiedAt === undefined
        ? null
        : Number(value.emailVerifiedAt),
  };
}

function auditEventPayload(event: AuditEventInput): string {
  return JSON.stringify([
    event.id,
    event.occurredAt,
    event.actorType,
    event.actorId,
    event.tenantId,
    event.action,
    event.resourceType,
    event.resourceId,
    event.result,
    event.requestId,
    event.clientId,
    event.reasonCode,
  ]);
}

export class CloudAuthStore {
  private readonly db: Database;

  constructor(dbPath = ':memory:') {
    this.db = new Database(dbPath);
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE COLLATE NOCASE,
        password_hash TEXT NOT NULL,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        email_verified INTEGER NOT NULL DEFAULT 0,
        email_verified_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS email_tokens (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        email TEXT NOT NULL,
        purpose TEXT NOT NULL CHECK(purpose IN ('verify','reset')),
        expires_at INTEGER NOT NULL,
        used_at INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mfa_totp (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        secret_encrypted TEXT NOT NULL,
        confirmed_at INTEGER,
        last_used_step INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mfa_recovery_codes (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        used_at INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mfa_challenges (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        used_at INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS email_outbox (
        id TEXT PRIMARY KEY,
        payload_encrypted TEXT NOT NULL,
        attempts INTEGER NOT NULL,
        next_attempt_at INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','delivered','failed')),
        last_error TEXT,
        created_at INTEGER NOT NULL,
        delivered_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS passkeys (
        credential_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        public_key_jwk TEXT NOT NULL,
        algorithm INTEGER NOT NULL,
        sign_count INTEGER NOT NULL,
        transports TEXT,
        name TEXT,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS passkey_challenges (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        challenge TEXT NOT NULL,
        purpose TEXT NOT NULL CHECK(purpose IN ('register','authenticate')),
        mfa_challenge_hash TEXT,
        expires_at INTEGER NOT NULL,
        used_at INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS idempotency_keys (
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        status_code INTEGER NOT NULL,
        response_body TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (scope, key)
      );

      CREATE TABLE IF NOT EXISTS tenants (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        version INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cloud_sessions (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        content_json TEXT NOT NULL DEFAULT '{}',
        version INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tenant_quotas (
        tenant_id TEXT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
        monthly_token_limit INTEGER NOT NULL,
        used_tokens INTEGER NOT NULL,
        window_started_at INTEGER NOT NULL,
        window_ends_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS usage_events (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        workspace_id TEXT,
        session_id TEXT,
        metric TEXT NOT NULL,
        quantity INTEGER NOT NULL,
        cost_micros INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS billing_invoices (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        period_start INTEGER NOT NULL,
        period_end INTEGER NOT NULL,
        total_quantity INTEGER NOT NULL,
        total_cost_micros INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('issued','paid','void')),
        issued_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at INTEGER NOT NULL,
        paid_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS billing_refunds (
        id TEXT PRIMARY KEY,
        invoice_id TEXT NOT NULL REFERENCES billing_invoices(id) ON DELETE CASCADE,
        tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        amount_micros INTEGER NOT NULL,
        reason TEXT,
        created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memberships (
        tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK(role IN ('owner','admin','member','viewer')),
        created_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, user_id)
      );

      CREATE TABLE IF NOT EXISTS invitations (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        email TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('owner','admin','member','viewer')),
        token_hash TEXT NOT NULL UNIQUE,
        created_by TEXT NOT NULL REFERENCES users(id),
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        accepted_at INTEGER,
        accepted_by TEXT REFERENCES users(id),
        revoked_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        client_id TEXT NOT NULL,
        active_tenant_id TEXT NOT NULL REFERENCES tenants(id),
        created_at INTEGER NOT NULL,
        revoked_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS auth_codes (
        code_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        redirect_uri TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        scope TEXT NOT NULL,
        nonce TEXT,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        expires_at INTEGER NOT NULL,
        used_at INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS refresh_tokens (
        token_hash TEXT PRIMARY KEY,
        family_id TEXT NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        client_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        scope TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        absolute_expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        replaced_by_hash TEXT,
        revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_refresh_tokens_family ON refresh_tokens(family_id);

      CREATE TABLE IF NOT EXISTS device_codes (
        device_code_hash TEXT PRIMARY KEY,
        user_code TEXT NOT NULL UNIQUE,
        client_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        interval_seconds INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        approved_by TEXT REFERENCES users(id),
        approved_at INTEGER,
        denied_at INTEGER,
        used_at INTEGER,
        last_polled_at INTEGER,
        tenant_id TEXT REFERENCES tenants(id)
      );

      CREATE TABLE IF NOT EXISTS web_sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        csrf_token_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS revoked_jtis (
        jti TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS rate_limit_buckets (
        key TEXT PRIMARY KEY,
        count INTEGER NOT NULL,
        reset_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_export_state (
        id TEXT PRIMARY KEY,
        last_seq INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_events (
        id TEXT PRIMARY KEY,
        occurred_at INTEGER NOT NULL,
        actor_type TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        tenant_id TEXT,
        action TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        resource_id TEXT,
        result TEXT NOT NULL,
        request_id TEXT,
        client_id TEXT,
        reason_code TEXT,
        prev_hash TEXT,
        event_hash TEXT NOT NULL
      );
    `);
    const userColumns = this.db
      .query('PRAGMA table_info(users)')
      .all() as Array<{ name: string }>;
    const columnNames = new Set(userColumns.map((column) => column.name));
    if (!columnNames.has('email_verified')) {
      this.db.exec(
        'ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0;'
      );
    }
    if (!columnNames.has('email_verified_at')) {
      this.db.exec('ALTER TABLE users ADD COLUMN email_verified_at INTEGER;');
    }
    const workspaceColumns = this.db
      .query('PRAGMA table_info(workspaces)')
      .all() as Array<{ name: string }>;
    if (!workspaceColumns.some((column) => column.name === 'version')) {
      this.db.exec(
        'ALTER TABLE workspaces ADD COLUMN version INTEGER NOT NULL DEFAULT 1;'
      );
    }
    const cloudSessionColumns = this.db
      .query('PRAGMA table_info(cloud_sessions)')
      .all() as Array<{ name: string }>;
    if (!cloudSessionColumns.some((column) => column.name === 'version')) {
      this.db.exec(
        'ALTER TABLE cloud_sessions ADD COLUMN version INTEGER NOT NULL DEFAULT 1;'
      );
    }
    if (!cloudSessionColumns.some((column) => column.name === 'content_json')) {
      this.db.exec(
        "ALTER TABLE cloud_sessions ADD COLUMN content_json TEXT NOT NULL DEFAULT '{}';"
      );
    }
    const usageColumns = this.db
      .query('PRAGMA table_info(usage_events)')
      .all() as Array<{ name: string }>;
    if (!usageColumns.some((column) => column.name === 'cost_micros')) {
      this.db.exec(
        'ALTER TABLE usage_events ADD COLUMN cost_micros INTEGER NOT NULL DEFAULT 0;'
      );
    }
    const totpColumns = this.db
      .query('PRAGMA table_info(mfa_totp)')
      .all() as Array<{ name: string }>;
    if (!totpColumns.some((column) => column.name === 'last_used_step')) {
      this.db.exec(
        'ALTER TABLE mfa_totp ADD COLUMN last_used_step INTEGER;'
      );
    }
  }

  insertUser(user: UserRecord): void {
    this.db
      .query(
        `INSERT INTO users (id, email, password_hash, name, created_at, email_verified, email_verified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        user.id,
        user.email,
        user.passwordHash,
        user.name,
        user.createdAt,
        user.emailVerified ? 1 : 0,
        user.emailVerifiedAt
      );
  }

  findUserByEmail(email: string): UserRecord | null {
    const row = this.db
      .query(
        `SELECT id, email, password_hash AS passwordHash, name, created_at AS createdAt,
                email_verified AS emailVerified, email_verified_at AS emailVerifiedAt
         FROM users WHERE email = ?`
      )
      .get(email);
    return mapUserRow(row);
  }

  findUserById(id: string): UserRecord | null {
    const row = this.db
      .query(
        `SELECT id, email, password_hash AS passwordHash, name, created_at AS createdAt,
                email_verified AS emailVerified, email_verified_at AS emailVerifiedAt
         FROM users WHERE id = ?`
      )
      .get(id);
    return mapUserRow(row);
  }

  setEmailVerified(userId: string, at: number): void {
    this.db
      .query(
        `UPDATE users SET email_verified = 1, email_verified_at = ? WHERE id = ?`
      )
      .run(at, userId);
  }

  updateUserPassword(userId: string, passwordHash: string): void {
    this.db
      .query(`UPDATE users SET password_hash = ? WHERE id = ?`)
      .run(passwordHash, userId);
  }

  insertEmailToken(token: EmailTokenRecord): void {
    this.db
      .query(
        `INSERT INTO email_tokens
          (token_hash, user_id, email, purpose, expires_at, used_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        token.tokenHash,
        token.userId,
        token.email,
        token.purpose,
        token.expiresAt,
        token.usedAt,
        token.createdAt
      );
  }

  findEmailToken(tokenHash: string): EmailTokenRecord | null {
    const row = this.db
      .query(
        `SELECT token_hash AS tokenHash, user_id AS userId, email, purpose,
                expires_at AS expiresAt, used_at AS usedAt, created_at AS createdAt
         FROM email_tokens WHERE token_hash = ?`
      )
      .get(tokenHash);
    return (row as EmailTokenRecord | null) ?? null;
  }

  consumeEmailToken(
    tokenHash: string,
    purpose: EmailTokenPurpose,
    at: number
  ): boolean {
    const result = this.db
      .query(
        `UPDATE email_tokens SET used_at = ?
         WHERE token_hash = ? AND purpose = ? AND used_at IS NULL AND expires_at >= ?`
      )
      .run(at, tokenHash, purpose, at);
    return result.changes > 0;
  }

  deleteEmailToken(tokenHash: string): void {
    this.db
      .query(`DELETE FROM email_tokens WHERE token_hash = ?`)
      .run(tokenHash);
  }

  upsertTotpPending(userId: string, secretEncrypted: string, at: number): void {
    this.db
      .query(
        `INSERT INTO mfa_totp
          (user_id, secret_encrypted, confirmed_at, last_used_step, created_at)
         VALUES (?, ?, NULL, NULL, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           secret_encrypted = excluded.secret_encrypted,
           confirmed_at = NULL,
           last_used_step = NULL,
           created_at = excluded.created_at`
      )
      .run(userId, secretEncrypted, at);
  }

  findTotp(userId: string): TotpRecord | null {
    const row = this.db
      .query(
        `SELECT user_id AS userId, secret_encrypted AS secretEncrypted,
                confirmed_at AS confirmedAt,
                last_used_step AS lastUsedStep,
                created_at AS createdAt
         FROM mfa_totp WHERE user_id = ?`
      )
      .get(userId);
    return (row as TotpRecord | null) ?? null;
  }

  updateTotpLastUsedStep(userId: string, step: number): void {
    this.db
      .query(`UPDATE mfa_totp SET last_used_step = ? WHERE user_id = ?`)
      .run(step, userId);
  }

  confirmTotp(userId: string, at: number): void {
    this.db
      .query(`UPDATE mfa_totp SET confirmed_at = ? WHERE user_id = ?`)
      .run(at, userId);
  }

  deleteTotp(userId: string): void {
    this.db.query(`DELETE FROM mfa_totp WHERE user_id = ?`).run(userId);
  }

  deleteRecoveryCodes(userId: string): void {
    this.db
      .query(`DELETE FROM mfa_recovery_codes WHERE user_id = ?`)
      .run(userId);
  }

  insertRecoveryCode(userId: string, tokenHash: string, at: number): void {
    this.db
      .query(
        `INSERT INTO mfa_recovery_codes (token_hash, user_id, used_at, created_at)
         VALUES (?, ?, NULL, ?)`
      )
      .run(tokenHash, userId, at);
  }

  consumeRecoveryCode(
    userId: string,
    tokenHash: string,
    at: number
  ): boolean {
    const result = this.db
      .query(
        `UPDATE mfa_recovery_codes SET used_at = ?
         WHERE user_id = ? AND token_hash = ? AND used_at IS NULL`
      )
      .run(at, userId, tokenHash);
    return result.changes > 0;
  }

  insertMfaChallenge(challenge: MfaChallengeRecord): void {
    this.db
      .query(
        `INSERT INTO mfa_challenges
          (token_hash, user_id, expires_at, used_at, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(
        challenge.tokenHash,
        challenge.userId,
        challenge.expiresAt,
        challenge.usedAt,
        challenge.createdAt
      );
  }

  findMfaChallenge(tokenHash: string): MfaChallengeRecord | null {
    const row = this.db
      .query(
        `SELECT token_hash AS tokenHash, user_id AS userId,
                expires_at AS expiresAt, used_at AS usedAt,
                created_at AS createdAt
         FROM mfa_challenges WHERE token_hash = ?`
      )
      .get(tokenHash);
    return (row as MfaChallengeRecord | null) ?? null;
  }

  consumeMfaChallenge(tokenHash: string, at: number): boolean {
    const result = this.db
      .query(
        `UPDATE mfa_challenges SET used_at = ?
         WHERE token_hash = ? AND used_at IS NULL AND expires_at >= ?`
      )
      .run(at, tokenHash, at);
    return result.changes > 0;
  }

  insertEmailOutbox(record: EmailOutboxRecord): void {
    this.db
      .query(
        `INSERT INTO email_outbox
          (id, payload_encrypted, attempts, next_attempt_at, status, last_error, created_at, delivered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.payloadEncrypted,
        record.attempts,
        record.nextAttemptAt,
        record.status,
        record.lastError,
        record.createdAt,
        record.deliveredAt
      );
  }

  listDueEmailOutbox(now: number, limit = 20): EmailOutboxRecord[] {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    return this.db
      .query(
        `SELECT id, payload_encrypted AS payloadEncrypted,
                attempts, next_attempt_at AS nextAttemptAt, status,
                last_error AS lastError, created_at AS createdAt,
                delivered_at AS deliveredAt
         FROM email_outbox
         WHERE status = 'pending' AND next_attempt_at <= ?
         ORDER BY next_attempt_at ASC, id ASC LIMIT ?`
      )
      .all(now, safeLimit) as EmailOutboxRecord[];
  }

  markEmailOutboxDelivered(id: string, at: number): void {
    this.db
      .query(
        `UPDATE email_outbox
         SET status = 'delivered', delivered_at = ?, last_error = NULL
         WHERE id = ?`
      )
      .run(at, id);
  }

  updateEmailOutboxRetry(
    id: string,
    attempts: number,
    nextAttemptAt: number,
    lastError: string
  ): void {
    this.db
      .query(
        `UPDATE email_outbox
         SET attempts = ?, next_attempt_at = ?, last_error = ?
         WHERE id = ? AND status = 'pending'`
      )
      .run(attempts, nextAttemptAt, lastError, id);
  }

  markEmailOutboxFailed(
    id: string,
    attempts: number,
    lastError: string
  ): void {
    this.db
      .query(
        `UPDATE email_outbox
         SET status = 'failed', attempts = ?, last_error = ?
         WHERE id = ? AND status = 'pending'`
      )
      .run(attempts, lastError, id);
  }

  findEmailOutboxById(id: string): EmailOutboxRecord | null {
    const row = this.db
      .query(
        `SELECT id, payload_encrypted AS payloadEncrypted,
                attempts, next_attempt_at AS nextAttemptAt, status,
                last_error AS lastError, created_at AS createdAt,
                delivered_at AS deliveredAt
         FROM email_outbox WHERE id = ?`
      )
      .get(id);
    return (row as EmailOutboxRecord | null) ?? null;
  }

  listEmailOutboxPage(options: {
    status?: 'pending' | 'delivered' | 'failed';
    limit: number;
    cursor?: { createdAt: number; id: string };
  }): EmailOutboxRecord[] {
    let sql = `SELECT id, payload_encrypted AS payloadEncrypted,
                      attempts, next_attempt_at AS nextAttemptAt, status,
                      last_error AS lastError, created_at AS createdAt,
                      delivered_at AS deliveredAt
               FROM email_outbox WHERE 1 = 1`;
    const params: Array<string | number> = [];
    if (options.status) {
      sql += ` AND status = ?`;
      params.push(options.status);
    }
    if (options.cursor) {
      sql += ` AND (created_at > ? OR (created_at = ? AND id > ?))`;
      params.push(
        options.cursor.createdAt,
        options.cursor.createdAt,
        options.cursor.id
      );
    }
    sql += ` ORDER BY created_at ASC, id ASC LIMIT ?`;
    params.push(options.limit);
    return this.db.query(sql).all(...params) as EmailOutboxRecord[];
  }

  requeueEmailOutbox(id: string, at: number): boolean {
    const result = this.db
      .query(
        `UPDATE email_outbox
         SET status = 'pending', attempts = 0, next_attempt_at = ?,
             last_error = NULL, delivered_at = NULL
         WHERE id = ?`
      )
      .run(at, id);
    return result.changes > 0;
  }

  insertTenant(tenant: TenantRecord): void {
    this.db
      .query(
        `INSERT INTO tenants (id, name, created_at) VALUES (?, ?, ?)`
      )
      .run(tenant.id, tenant.name, tenant.createdAt);
  }

  findTenantById(id: string): TenantRecord | null {
    const row = this.db
      .query(
        `SELECT id, name, created_at AS createdAt FROM tenants WHERE id = ?`
      )
      .get(id);
    return (row as TenantRecord | null) ?? null;
  }

  listAllWorkspaces(tenantId: string): WorkspaceRecord[] {
    return this.db
      .query(
        `SELECT id, tenant_id AS tenantId, name, created_by AS createdBy,
                version, created_at AS createdAt, updated_at AS updatedAt
         FROM workspaces WHERE tenant_id = ?
         ORDER BY created_at ASC, id ASC`
      )
      .all(tenantId) as WorkspaceRecord[];
  }

  listAllCloudSessions(tenantId: string): CloudSessionRecord[] {
    const rows = this.db
      .query(
        `SELECT id, tenant_id AS tenantId, user_id AS userId,
                workspace_id AS workspaceId, title,
                content_json AS contentJson, version,
                created_at AS createdAt, updated_at AS updatedAt
         FROM cloud_sessions WHERE tenant_id = ?
         ORDER BY created_at ASC, id ASC`
      )
      .all(tenantId) as Array<
      Omit<CloudSessionRecord, 'content'> & { contentJson: string }
    >;
    return rows.map((row) => this.mapCloudSessionRow(row));
  }

  listInvitationsByTenant(tenantId: string): InvitationRecord[] {
    return this.db
      .query(
        `SELECT id, tenant_id AS tenantId, email, role,
                token_hash AS tokenHash, created_by AS createdBy,
                created_at AS createdAt, expires_at AS expiresAt,
                accepted_at AS acceptedAt, accepted_by AS acceptedBy,
                revoked_at AS revokedAt
         FROM invitations WHERE tenant_id = ?
         ORDER BY created_at ASC, id ASC`
      )
      .all(tenantId) as InvitationRecord[];
  }

  listAdminUsersPage(options: {
    query?: string;
    limit: number;
    cursor?: { createdAt: number; id: string };
  }): AdminUserRecord[] {
    let sql = `SELECT id, email, name, created_at AS createdAt,
                      email_verified AS emailVerified
               FROM users WHERE 1 = 1`;
    const params: Array<string | number> = [];
    if (options.query) {
      const needle = options.query.toLowerCase();
      sql += ` AND (instr(lower(email), ?) > 0 OR instr(lower(name), ?) > 0)`;
      params.push(needle, needle);
    }
    if (options.cursor) {
      sql += ` AND (created_at < ? OR (created_at = ? AND id < ?))`;
      params.push(
        options.cursor.createdAt,
        options.cursor.createdAt,
        options.cursor.id
      );
    }
    sql += ` ORDER BY created_at DESC, id DESC LIMIT ?`;
    params.push(options.limit);
    const rows = this.db.query(sql).all(...params) as Array<
      Omit<AdminUserRecord, 'emailVerified'> & { emailVerified: number }
    >;
    return rows.map((row) => ({
      ...row,
      emailVerified: Boolean(row.emailVerified),
    }));
  }

  listAdminTenantsPage(options: {
    query?: string;
    limit: number;
    cursor?: { createdAt: number; id: string };
  }): AdminTenantRecord[] {
    let sql = `SELECT t.id, t.name, t.created_at AS createdAt,
                      (SELECT COUNT(*) FROM memberships m
                       WHERE m.tenant_id = t.id) AS memberCount
               FROM tenants t WHERE 1 = 1`;
    const params: Array<string | number> = [];
    if (options.query) {
      sql += ` AND instr(lower(t.name), ?) > 0`;
      params.push(options.query.toLowerCase());
    }
    if (options.cursor) {
      sql += ` AND (t.created_at < ? OR (t.created_at = ? AND t.id < ?))`;
      params.push(
        options.cursor.createdAt,
        options.cursor.createdAt,
        options.cursor.id
      );
    }
    sql += ` ORDER BY t.created_at DESC, t.id DESC LIMIT ?`;
    params.push(options.limit);
    return this.db.query(sql).all(...params) as AdminTenantRecord[];
  }

  getAdminStats(now: number): {
    users: number;
    tenants: number;
    memberships: number;
    activeSessions: number;
    activeWebSessions: number;
    passkeys: number;
    pendingInvitations: number;
    outboxPending: number;
    outboxFailed: number;
    auditEvents: number;
    usageEvents: number;
    invoices: number;
  } {
    const count = (sql: string, ...params: number[]): number => {
      const row = this.db.query(sql).get(...params) as { count: number };
      return Number(row.count);
    };
    return {
      users: count(`SELECT COUNT(*) AS count FROM users`),
      tenants: count(`SELECT COUNT(*) AS count FROM tenants`),
      memberships: count(`SELECT COUNT(*) AS count FROM memberships`),
      activeSessions: count(
        `SELECT COUNT(*) AS count FROM sessions WHERE revoked_at IS NULL`
      ),
      activeWebSessions: count(
        `SELECT COUNT(*) AS count FROM web_sessions
         WHERE revoked_at IS NULL AND expires_at >= ?`,
        now
      ),
      passkeys: count(`SELECT COUNT(*) AS count FROM passkeys`),
      pendingInvitations: count(
        `SELECT COUNT(*) AS count FROM invitations
         WHERE accepted_at IS NULL AND revoked_at IS NULL AND expires_at >= ?`,
        now
      ),
      outboxPending: count(
        `SELECT COUNT(*) AS count FROM email_outbox WHERE status = 'pending'`
      ),
      outboxFailed: count(
        `SELECT COUNT(*) AS count FROM email_outbox WHERE status = 'failed'`
      ),
      auditEvents: count(`SELECT COUNT(*) AS count FROM audit_events`),
      usageEvents: count(`SELECT COUNT(*) AS count FROM usage_events`),
      invoices: count(`SELECT COUNT(*) AS count FROM billing_invoices`),
    };
  }

  findTenantQuota(tenantId: string): TenantQuotaRecord | null {
    const row = this.db
      .query(
        `SELECT tenant_id AS tenantId,
                monthly_token_limit AS monthlyTokenLimit,
                used_tokens AS usedTokens,
                window_started_at AS windowStartedAt,
                window_ends_at AS windowEndsAt,
                updated_at AS updatedAt
         FROM tenant_quotas WHERE tenant_id = ?`
      )
      .get(tenantId);
    return (row as TenantQuotaRecord | null) ?? null;
  }

  insertTenantQuota(record: TenantQuotaRecord): void {
    this.db
      .query(
        `INSERT INTO tenant_quotas
          (tenant_id, monthly_token_limit, used_tokens, window_started_at, window_ends_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.tenantId,
        record.monthlyTokenLimit,
        record.usedTokens,
        record.windowStartedAt,
        record.windowEndsAt,
        record.updatedAt
      );
  }

  updateTenantQuota(record: TenantQuotaRecord): void {
    this.db
      .query(
        `UPDATE tenant_quotas
         SET monthly_token_limit = ?, used_tokens = ?,
             window_started_at = ?, window_ends_at = ?, updated_at = ?
         WHERE tenant_id = ?`
      )
      .run(
        record.monthlyTokenLimit,
        record.usedTokens,
        record.windowStartedAt,
        record.windowEndsAt,
        record.updatedAt,
        record.tenantId
      );
  }

  insertUsageEvent(record: UsageEventRecord): void {
    this.db
      .query(
        `INSERT INTO usage_events
          (id, tenant_id, user_id, workspace_id, session_id, metric, quantity, cost_micros, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.tenantId,
        record.userId,
        record.workspaceId,
        record.sessionId,
        record.metric,
        record.quantity,
        record.costMicros,
        record.createdAt
      );
  }

  listUsageEventsPage(
    tenantId: string,
    limit: number,
    cursor?: { createdAt: number; id: string }
  ): UsageEventRecord[] {
    if (cursor) {
      return this.db
        .query(
          `SELECT id, tenant_id AS tenantId, user_id AS userId,
                  workspace_id AS workspaceId, session_id AS sessionId,
                  metric, quantity, cost_micros AS costMicros,
                  created_at AS createdAt
           FROM usage_events
           WHERE tenant_id = ?
             AND (created_at < ? OR (created_at = ? AND id < ?))
           ORDER BY created_at DESC, id DESC LIMIT ?`
        )
        .all(
          tenantId,
          cursor.createdAt,
          cursor.createdAt,
          cursor.id,
          limit
        ) as UsageEventRecord[];
    }
    return this.db
      .query(
        `SELECT id, tenant_id AS tenantId, user_id AS userId,
                workspace_id AS workspaceId, session_id AS sessionId,
                metric, quantity, cost_micros AS costMicros,
                created_at AS createdAt
         FROM usage_events WHERE tenant_id = ?
         ORDER BY created_at DESC, id DESC LIMIT ?`
      )
      .all(tenantId, limit) as UsageEventRecord[];
  }

  insertBillingInvoice(record: BillingInvoiceRecord): void {
    this.db
      .query(
        `INSERT INTO billing_invoices
          (id, tenant_id, period_start, period_end, total_quantity,
           total_cost_micros, status, issued_by, created_at, paid_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.tenantId,
        record.periodStart,
        record.periodEnd,
        record.totalQuantity,
        record.totalCostMicros,
        record.status,
        record.issuedBy,
        record.createdAt,
        record.paidAt
      );
  }

  findBillingInvoiceById(id: string): BillingInvoiceRecord | null {
    const row = this.db
      .query(
        `SELECT id, tenant_id AS tenantId,
                period_start AS periodStart, period_end AS periodEnd,
                total_quantity AS totalQuantity,
                total_cost_micros AS totalCostMicros,
                status, issued_by AS issuedBy,
                created_at AS createdAt, paid_at AS paidAt
         FROM billing_invoices WHERE id = ?`
      )
      .get(id);
    return (row as BillingInvoiceRecord | null) ?? null;
  }

  listBillingInvoicesPage(
    tenantId: string,
    limit: number,
    cursor?: { createdAt: number; id: string }
  ): BillingInvoiceRecord[] {
    if (cursor) {
      return this.db
        .query(
          `SELECT id, tenant_id AS tenantId,
                  period_start AS periodStart, period_end AS periodEnd,
                  total_quantity AS totalQuantity,
                  total_cost_micros AS totalCostMicros,
                  status, issued_by AS issuedBy,
                  created_at AS createdAt, paid_at AS paidAt
           FROM billing_invoices
           WHERE tenant_id = ?
             AND (created_at < ? OR (created_at = ? AND id < ?))
           ORDER BY created_at DESC, id DESC LIMIT ?`
        )
        .all(
          tenantId,
          cursor.createdAt,
          cursor.createdAt,
          cursor.id,
          limit
        ) as BillingInvoiceRecord[];
    }
    return this.db
      .query(
        `SELECT id, tenant_id AS tenantId,
                period_start AS periodStart, period_end AS periodEnd,
                total_quantity AS totalQuantity,
                total_cost_micros AS totalCostMicros,
                status, issued_by AS issuedBy,
                created_at AS createdAt, paid_at AS paidAt
         FROM billing_invoices WHERE tenant_id = ?
         ORDER BY created_at DESC, id DESC LIMIT ?`
      )
      .all(tenantId, limit) as BillingInvoiceRecord[];
  }

  markBillingInvoicePaid(
    id: string,
    tenantId: string,
    at: number
  ): boolean {
    const result = this.db
      .query(
        `UPDATE billing_invoices
         SET status = 'paid', paid_at = ?
         WHERE id = ? AND tenant_id = ? AND status = 'issued'`
      )
      .run(at, id, tenantId);
    return result.changes > 0;
  }

  insertBillingRefund(record: BillingRefundRecord): void {
    this.db
      .query(
        `INSERT INTO billing_refunds
          (id, invoice_id, tenant_id, amount_micros, reason, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.invoiceId,
        record.tenantId,
        record.amountMicros,
        record.reason,
        record.createdBy,
        record.createdAt
      );
  }

  sumBillingRefunds(invoiceId: string): number {
    const row = this.db
      .query(
        `SELECT COALESCE(SUM(amount_micros), 0) AS total
         FROM billing_refunds WHERE invoice_id = ?`
      )
      .get(invoiceId) as { total: number };
    return Number(row.total);
  }

  listBillingRefundsPage(
    tenantId: string,
    invoiceId: string,
    limit: number,
    cursor?: { createdAt: number; id: string }
  ): BillingRefundRecord[] {
    if (cursor) {
      return this.db
        .query(
          `SELECT id, invoice_id AS invoiceId, tenant_id AS tenantId,
                  amount_micros AS amountMicros, reason,
                  created_by AS createdBy, created_at AS createdAt
           FROM billing_refunds
           WHERE tenant_id = ? AND invoice_id = ?
             AND (created_at < ? OR (created_at = ? AND id < ?))
           ORDER BY created_at DESC, id DESC LIMIT ?`
        )
        .all(
          tenantId,
          invoiceId,
          cursor.createdAt,
          cursor.createdAt,
          cursor.id,
          limit
        ) as BillingRefundRecord[];
    }
    return this.db
      .query(
        `SELECT id, invoice_id AS invoiceId, tenant_id AS tenantId,
                amount_micros AS amountMicros, reason,
                created_by AS createdBy, created_at AS createdAt
         FROM billing_refunds
         WHERE tenant_id = ? AND invoice_id = ?
         ORDER BY created_at DESC, id DESC LIMIT ?`
      )
      .all(tenantId, invoiceId, limit) as BillingRefundRecord[];
  }

  voidBillingInvoice(id: string, tenantId: string): boolean {
    const result = this.db
      .query(
        `UPDATE billing_invoices
         SET status = 'void'
         WHERE id = ? AND tenant_id = ? AND status = 'issued'`
      )
      .run(id, tenantId);
    return result.changes > 0;
  }

  summarizeUsageEvents(
    tenantId: string,
    from: number,
    to: number
  ): Array<{
    metric: string;
    quantity: number;
    costMicros: number;
    events: number;
  }> {
    return this.db
      .query(
        `SELECT metric, SUM(quantity) AS quantity,
                SUM(cost_micros) AS costMicros, COUNT(*) AS events
         FROM usage_events
         WHERE tenant_id = ? AND created_at >= ? AND created_at <= ?
         GROUP BY metric
         ORDER BY metric ASC`
      )
      .all(tenantId, from, to) as Array<{
      metric: string;
      quantity: number;
      costMicros: number;
      events: number;
    }>;
  }

  insertWorkspace(record: WorkspaceRecord): void {
    this.db
      .query(
        `INSERT INTO workspaces
          (id, tenant_id, name, created_by, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.tenantId,
        record.name,
        record.createdBy,
        record.version,
        record.createdAt,
        record.updatedAt
      );
  }

  findWorkspaceById(id: string): WorkspaceRecord | null {
    const row = this.db
      .query(
        `SELECT id, tenant_id AS tenantId, name, created_by AS createdBy,
                version, created_at AS createdAt, updated_at AS updatedAt
         FROM workspaces WHERE id = ?`
      )
      .get(id);
    return (row as WorkspaceRecord | null) ?? null;
  }

  listWorkspacesPage(
    tenantId: string,
    limit: number,
    cursor?: { createdAt: number; id: string }
  ): WorkspaceRecord[] {
    if (cursor) {
      return this.db
        .query(
          `SELECT id, tenant_id AS tenantId, name, created_by AS createdBy,
                  version, created_at AS createdAt, updated_at AS updatedAt
           FROM workspaces
           WHERE tenant_id = ?
             AND (created_at > ? OR (created_at = ? AND id > ?))
           ORDER BY created_at ASC, id ASC LIMIT ?`
        )
        .all(
          tenantId,
          cursor.createdAt,
          cursor.createdAt,
          cursor.id,
          limit
        ) as WorkspaceRecord[];
    }
    return this.db
      .query(
        `SELECT id, tenant_id AS tenantId, name, created_by AS createdBy,
                version, created_at AS createdAt, updated_at AS updatedAt
         FROM workspaces WHERE tenant_id = ?
         ORDER BY created_at ASC, id ASC LIMIT ?`
      )
      .all(tenantId, limit) as WorkspaceRecord[];
  }

  updateWorkspace(
    id: string,
    tenantId: string,
    name: string,
    expectedVersion: number,
    at: number
  ): boolean {
    const result = this.db
      .query(
        `UPDATE workspaces
         SET name = ?, version = version + 1, updated_at = ?
         WHERE id = ? AND tenant_id = ? AND version = ?`
      )
      .run(name, at, id, tenantId, expectedVersion);
    return result.changes > 0;
  }

  deleteWorkspace(
    id: string,
    tenantId: string,
    at: number
  ): boolean {
    this.db
      .query(
        `UPDATE cloud_sessions
         SET workspace_id = NULL, version = version + 1, updated_at = ?
         WHERE tenant_id = ? AND workspace_id = ?`
      )
      .run(at, tenantId, id);
    const result = this.db
      .query(`DELETE FROM workspaces WHERE id = ? AND tenant_id = ?`)
      .run(id, tenantId);
    return result.changes > 0;
  }

  private mapCloudSessionRow(
    row: Omit<CloudSessionRecord, 'content'> & { contentJson: string }
  ): CloudSessionRecord {
    const { contentJson, ...rest } = row;
    let content: unknown = {};
    try {
      content = contentJson ? JSON.parse(contentJson) : {};
    } catch {
      content = {};
    }
    return { ...rest, content };
  }

  insertCloudSession(record: CloudSessionRecord): void {
    this.db
      .query(
        `INSERT INTO cloud_sessions
          (id, tenant_id, user_id, workspace_id, title, content_json, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.tenantId,
        record.userId,
        record.workspaceId,
        record.title,
        JSON.stringify(record.content ?? {}),
        record.version,
        record.createdAt,
        record.updatedAt
      );
  }

  findCloudSessionById(id: string): CloudSessionRecord | null {
    const row = this.db
      .query(
        `SELECT id, tenant_id AS tenantId, user_id AS userId,
                workspace_id AS workspaceId, title,
                content_json AS contentJson, version,
                created_at AS createdAt, updated_at AS updatedAt
         FROM cloud_sessions WHERE id = ?`
      )
      .get(id) as
      | (Omit<CloudSessionRecord, 'content'> & { contentJson: string })
      | null;
    return row ? this.mapCloudSessionRow(row) : null;
  }

  listCloudSessionsPage(
    tenantId: string,
    userId: string,
    limit: number,
    cursor?: { createdAt: number; id: string }
  ): CloudSessionRecord[] {
    if (cursor) {
      const rows = this.db
        .query(
          `SELECT id, tenant_id AS tenantId, user_id AS userId,
                  workspace_id AS workspaceId, title,
                  content_json AS contentJson, version,
                  created_at AS createdAt, updated_at AS updatedAt
           FROM cloud_sessions
           WHERE tenant_id = ? AND user_id = ?
             AND (created_at < ? OR (created_at = ? AND id < ?))
           ORDER BY created_at DESC, id DESC LIMIT ?`
        )
        .all(
          tenantId,
          userId,
          cursor.createdAt,
          cursor.createdAt,
          cursor.id,
          limit
        ) as Array<
        Omit<CloudSessionRecord, 'content'> & { contentJson: string }
      >;
      return rows.map((row) => this.mapCloudSessionRow(row));
    }
    const rows = this.db
      .query(
        `SELECT id, tenant_id AS tenantId, user_id AS userId,
                workspace_id AS workspaceId, title,
                content_json AS contentJson, version,
                created_at AS createdAt, updated_at AS updatedAt
         FROM cloud_sessions
         WHERE tenant_id = ? AND user_id = ?
         ORDER BY created_at DESC, id DESC LIMIT ?`
      )
      .all(tenantId, userId, limit) as Array<
      Omit<CloudSessionRecord, 'content'> & { contentJson: string }
    >;
    return rows.map((row) => this.mapCloudSessionRow(row));
  }

  updateCloudSession(
    id: string,
    tenantId: string,
    userId: string,
    input: {
      title: string;
      workspaceId: string | null;
      content: unknown;
    },
    expectedVersion: number,
    at: number
  ): boolean {
    const result = this.db
      .query(
        `UPDATE cloud_sessions
         SET title = ?, workspace_id = ?, content_json = ?,
             version = version + 1, updated_at = ?
         WHERE id = ? AND tenant_id = ? AND user_id = ? AND version = ?`
      )
      .run(
        input.title,
        input.workspaceId,
        JSON.stringify(input.content ?? {}),
        at,
        id,
        tenantId,
        userId,
        expectedVersion
      );
    return result.changes > 0;
  }

  deleteCloudSession(
    id: string,
    tenantId: string,
    userId: string
  ): boolean {
    const result = this.db
      .query(
        `DELETE FROM cloud_sessions
         WHERE id = ? AND tenant_id = ? AND user_id = ?`
      )
      .run(id, tenantId, userId);
    return result.changes > 0;
  }

  deleteUserData(userId: string): void {
    const user = this.findUserById(userId);
    this.db
      .query(`DELETE FROM device_codes WHERE approved_by = ?`)
      .run(userId);
    this.db
      .query(
        `DELETE FROM invitations
         WHERE created_by = ? OR accepted_by = ?
            OR (email IS NOT NULL AND email = ?)`
      )
      .run(userId, userId, user?.email ?? '');
    this.db
      .query(`DELETE FROM refresh_tokens WHERE user_id = ?`)
      .run(userId);
    this.db.query(`DELETE FROM auth_codes WHERE user_id = ?`).run(userId);
    this.db.query(`DELETE FROM sessions WHERE user_id = ?`).run(userId);
    this.db
      .query(`DELETE FROM cloud_sessions WHERE user_id = ?`)
      .run(userId);
    this.db
      .query(`UPDATE workspaces SET created_by = NULL WHERE created_by = ?`)
      .run(userId);
    this.db
      .query(`UPDATE usage_events SET user_id = NULL WHERE user_id = ?`)
      .run(userId);
    this.db
      .query(`UPDATE billing_invoices SET issued_by = NULL WHERE issued_by = ?`)
      .run(userId);
    this.db
      .query(`UPDATE billing_refunds SET created_by = NULL WHERE created_by = ?`)
      .run(userId);
    this.db.query(`DELETE FROM web_sessions WHERE user_id = ?`).run(userId);
    this.db.query(`DELETE FROM email_tokens WHERE user_id = ?`).run(userId);
    this.db.query(`DELETE FROM passkeys WHERE user_id = ?`).run(userId);
    this.db.query(`DELETE FROM mfa_challenges WHERE user_id = ?`).run(userId);
    this.db
      .query(`DELETE FROM mfa_recovery_codes WHERE user_id = ?`)
      .run(userId);
    this.db.query(`DELETE FROM mfa_totp WHERE user_id = ?`).run(userId);
    this.db.query(`DELETE FROM memberships WHERE user_id = ?`).run(userId);
    this.db.query(`DELETE FROM users WHERE id = ?`).run(userId);
  }

  deleteTenantData(tenantId: string): void {
    this.db
      .query(`DELETE FROM cloud_sessions WHERE tenant_id = ?`)
      .run(tenantId);
    this.db
      .query(`DELETE FROM workspaces WHERE tenant_id = ?`)
      .run(tenantId);
    this.db
      .query(`DELETE FROM usage_events WHERE tenant_id = ?`)
      .run(tenantId);
    this.db
      .query(`DELETE FROM tenant_quotas WHERE tenant_id = ?`)
      .run(tenantId);
    this.db
      .query(`DELETE FROM billing_refunds WHERE tenant_id = ?`)
      .run(tenantId);
    this.db
      .query(`DELETE FROM billing_invoices WHERE tenant_id = ?`)
      .run(tenantId);
    this.db
      .query(
        `DELETE FROM refresh_tokens
         WHERE tenant_id = ?
            OR session_id IN (
              SELECT id FROM sessions WHERE active_tenant_id = ?
            )`
      )
      .run(tenantId, tenantId);
    this.db
      .query(`DELETE FROM sessions WHERE active_tenant_id = ?`)
      .run(tenantId);
    this.db
      .query(`DELETE FROM auth_codes WHERE tenant_id = ?`)
      .run(tenantId);
    this.db
      .query(`DELETE FROM device_codes WHERE tenant_id = ?`)
      .run(tenantId);
    this.db
      .query(`DELETE FROM invitations WHERE tenant_id = ?`)
      .run(tenantId);
    this.db
      .query(`DELETE FROM memberships WHERE tenant_id = ?`)
      .run(tenantId);
    this.db.query(`DELETE FROM tenants WHERE id = ?`).run(tenantId);
  }

  listTenantsForUser(userId: string): TenantWithRole[] {
    return this.db
      .query(
        `SELECT t.id, t.name, t.created_at AS createdAt, m.role
         FROM tenants t
         INNER JOIN memberships m ON m.tenant_id = t.id
         WHERE m.user_id = ?
         ORDER BY t.created_at ASC, t.rowid ASC`
      )
      .all(userId) as TenantWithRole[];
  }

  listTenantsPage(
    userId: string,
    limit: number,
    cursor?: { createdAt: number; id: string }
  ): TenantWithRole[] {
    if (cursor) {
      return this.db
        .query(
          `SELECT t.id, t.name, t.created_at AS createdAt, m.role
           FROM tenants t
           INNER JOIN memberships m ON m.tenant_id = t.id
           WHERE m.user_id = ?
             AND (t.created_at > ? OR (t.created_at = ? AND t.id > ?))
           ORDER BY t.created_at ASC, t.id ASC LIMIT ?`
        )
        .all(
          userId,
          cursor.createdAt,
          cursor.createdAt,
          cursor.id,
          limit
        ) as TenantWithRole[];
    }
    return this.db
      .query(
        `SELECT t.id, t.name, t.created_at AS createdAt, m.role
         FROM tenants t
         INNER JOIN memberships m ON m.tenant_id = t.id
         WHERE m.user_id = ?
         ORDER BY t.created_at ASC, t.id ASC LIMIT ?`
      )
      .all(userId, limit) as TenantWithRole[];
  }

  insertMembership(membership: MembershipRecord): void {
    this.db
      .query(
        `INSERT INTO memberships (tenant_id, user_id, role, created_at)
         VALUES (?, ?, ?, ?)`
      )
      .run(
        membership.tenantId,
        membership.userId,
        membership.role,
        membership.createdAt
      );
  }

  findMembership(
    tenantId: string,
    userId: string
  ): MembershipRecord | null {
    const row = this.db
      .query(
        `SELECT tenant_id AS tenantId, user_id AS userId, role, created_at AS createdAt
         FROM memberships WHERE tenant_id = ? AND user_id = ?`
      )
      .get(tenantId, userId);
    return (row as MembershipRecord | null) ?? null;
  }

  listMembers(tenantId: string): MemberView[] {
    return this.db
      .query(
        `SELECT m.user_id AS userId, u.email, u.name, m.role, m.created_at AS createdAt
         FROM memberships m
         INNER JOIN users u ON u.id = m.user_id
         WHERE m.tenant_id = ?
         ORDER BY m.created_at ASC, m.user_id ASC`
      )
      .all(tenantId) as MemberView[];
  }

  listMembersPage(
    tenantId: string,
    limit: number,
    cursor?: { createdAt: number; userId: string }
  ): MemberView[] {
    if (cursor) {
      return this.db
        .query(
          `SELECT m.user_id AS userId, u.email, u.name, m.role, m.created_at AS createdAt
           FROM memberships m
           INNER JOIN users u ON u.id = m.user_id
           WHERE m.tenant_id = ?
             AND (m.created_at > ? OR (m.created_at = ? AND m.user_id > ?))
           ORDER BY m.created_at ASC, m.user_id ASC LIMIT ?`
        )
        .all(
          tenantId,
          cursor.createdAt,
          cursor.createdAt,
          cursor.userId,
          limit
        ) as MemberView[];
    }
    return this.db
      .query(
        `SELECT m.user_id AS userId, u.email, u.name, m.role, m.created_at AS createdAt
         FROM memberships m
         INNER JOIN users u ON u.id = m.user_id
         WHERE m.tenant_id = ?
         ORDER BY m.created_at ASC, m.user_id ASC LIMIT ?`
      )
      .all(tenantId, limit) as MemberView[];
  }

  updateMembershipRole(
    tenantId: string,
    userId: string,
    role: MembershipRole
  ): void {
    this.db
      .query(
        `UPDATE memberships SET role = ? WHERE tenant_id = ? AND user_id = ?`
      )
      .run(role, tenantId, userId);
  }

  deleteMembership(tenantId: string, userId: string): void {
    this.db
      .query(`DELETE FROM memberships WHERE tenant_id = ? AND user_id = ?`)
      .run(tenantId, userId);
  }

  countOwners(tenantId: string): number {
    const row = this.db
      .query(
        `SELECT COUNT(*) AS count FROM memberships WHERE tenant_id = ? AND role = 'owner'`
      )
      .get(tenantId) as { count: number };
    return Number(row.count);
  }

  insertInvitation(invitation: InvitationRecord): void {
    this.db
      .query(
        `INSERT INTO invitations
          (id, tenant_id, email, role, token_hash, created_by, created_at, expires_at, accepted_at, accepted_by, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        invitation.id,
        invitation.tenantId,
        invitation.email,
        invitation.role,
        invitation.tokenHash,
        invitation.createdBy,
        invitation.createdAt,
        invitation.expiresAt,
        invitation.acceptedAt,
        invitation.acceptedBy,
        invitation.revokedAt
      );
  }

  findInvitationByTokenHash(tokenHash: string): InvitationRecord | null {
    const row = this.db
      .query(
        `SELECT id, tenant_id AS tenantId, email, role, token_hash AS tokenHash,
                created_by AS createdBy, created_at AS createdAt, expires_at AS expiresAt,
                accepted_at AS acceptedAt, accepted_by AS acceptedBy, revoked_at AS revokedAt
         FROM invitations WHERE token_hash = ?`
      )
      .get(tokenHash);
    return (row as InvitationRecord | null) ?? null;
  }

  findInvitationById(id: string): InvitationRecord | null {
    const row = this.db
      .query(
        `SELECT id, tenant_id AS tenantId, email, role, token_hash AS tokenHash,
                created_by AS createdBy, created_at AS createdAt, expires_at AS expiresAt,
                accepted_at AS acceptedAt, accepted_by AS acceptedBy, revoked_at AS revokedAt
         FROM invitations WHERE id = ?`
      )
      .get(id);
    return (row as InvitationRecord | null) ?? null;
  }

  markInvitationAccepted(
    id: string,
    userId: string,
    at: number
  ): boolean {
    const result = this.db
      .query(
        `UPDATE invitations SET accepted_at = ?, accepted_by = ?
         WHERE id = ? AND accepted_at IS NULL AND revoked_at IS NULL`
      )
      .run(at, userId, id);
    return result.changes > 0;
  }

  revokeInvitation(id: string, at: number): void {
    this.db
      .query(
        `UPDATE invitations SET revoked_at = ?
         WHERE id = ? AND accepted_at IS NULL AND revoked_at IS NULL`
      )
      .run(at, id);
  }

  revokeInvitationsByCreator(
    tenantId: string,
    createdBy: string,
    at: number
  ): void {
    this.db
      .query(
        `UPDATE invitations SET revoked_at = ?
         WHERE tenant_id = ? AND created_by = ?
           AND accepted_at IS NULL AND revoked_at IS NULL`
      )
      .run(at, tenantId, createdBy);
  }

  insertSession(session: {
    id: string;
    userId: string;
    clientId: string;
    activeTenantId: string;
    createdAt: number;
  }): void {
    this.db
      .query(
        `INSERT INTO sessions (id, user_id, client_id, active_tenant_id, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(
        session.id,
        session.userId,
        session.clientId,
        session.activeTenantId,
        session.createdAt
      );
  }

  findSessionById(id: string): SessionRecord | null {
    const row = this.db
      .query(
        `SELECT id, user_id AS userId, client_id AS clientId,
                active_tenant_id AS activeTenantId, created_at AS createdAt,
                revoked_at AS revokedAt
         FROM sessions WHERE id = ?`
      )
      .get(id);
    return (row as SessionRecord | null) ?? null;
  }

  listSessionsByUser(userId: string): SessionRecord[] {
    return this.db
      .query(
        `SELECT id, user_id AS userId, client_id AS clientId,
                active_tenant_id AS activeTenantId, created_at AS createdAt,
                revoked_at AS revokedAt
         FROM sessions WHERE user_id = ?
         ORDER BY created_at DESC, id DESC`
      )
      .all(userId) as SessionRecord[];
  }

  updateSessionTenant(id: string, tenantId: string): void {
    this.db
      .query(`UPDATE sessions SET active_tenant_id = ? WHERE id = ?`)
      .run(tenantId, id);
  }

  revokeSession(id: string, at: number): void {
    this.db
      .query(`UPDATE sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?`)
      .run(at, id);
  }

  insertAuthCode(code: AuthCodeRecord): void {
    this.db
      .query(
        `INSERT INTO auth_codes
          (code_hash, client_id, user_id, redirect_uri, code_challenge, scope, nonce, tenant_id, expires_at, used_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        code.codeHash,
        code.clientId,
        code.userId,
        code.redirectUri,
        code.codeChallenge,
        code.scope,
        code.nonce,
        code.tenantId,
        code.expiresAt,
        code.usedAt,
        code.createdAt
      );
  }

  findAuthCode(codeHash: string): AuthCodeRecord | null {
    const row = this.db
      .query(
        `SELECT code_hash AS codeHash, client_id AS clientId, user_id AS userId,
                redirect_uri AS redirectUri, code_challenge AS codeChallenge, scope,
                nonce, tenant_id AS tenantId, expires_at AS expiresAt,
                used_at AS usedAt, created_at AS createdAt
         FROM auth_codes WHERE code_hash = ?`
      )
      .get(codeHash);
    return (row as AuthCodeRecord | null) ?? null;
  }

  markAuthCodeUsed(codeHash: string, at: number): boolean {
    const result = this.db
      .query(
        `UPDATE auth_codes SET used_at = ?
         WHERE code_hash = ? AND used_at IS NULL`
      )
      .run(at, codeHash);
    return result.changes > 0;
  }

  insertRefreshToken(token: RefreshTokenRecord): void {
    this.db
      .query(
        `INSERT INTO refresh_tokens
          (token_hash, family_id, session_id, user_id, client_id, tenant_id, scope, expires_at, absolute_expires_at, created_at, replaced_by_hash, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        token.tokenHash,
        token.familyId,
        token.sessionId,
        token.userId,
        token.clientId,
        token.tenantId,
        token.scope,
        token.expiresAt,
        token.absoluteExpiresAt,
        token.createdAt,
        token.replacedByHash,
        token.revokedAt
      );
  }

  findRefreshToken(tokenHash: string): RefreshTokenRecord | null {
    const row = this.db
      .query(
        `SELECT token_hash AS tokenHash, family_id AS familyId, session_id AS sessionId,
                user_id AS userId, client_id AS clientId, tenant_id AS tenantId,
                scope, expires_at AS expiresAt, absolute_expires_at AS absoluteExpiresAt,
                created_at AS createdAt, replaced_by_hash AS replacedByHash,
                revoked_at AS revokedAt
         FROM refresh_tokens WHERE token_hash = ?`
      )
      .get(tokenHash);
    return (row as RefreshTokenRecord | null) ?? null;
  }

  markRefreshTokenRotated(
    oldTokenHash: string,
    newTokenHash: string,
    at: number
  ): boolean {
    const result = this.db
      .query(
        `UPDATE refresh_tokens SET replaced_by_hash = ?
         WHERE token_hash = ? AND replaced_by_hash IS NULL AND revoked_at IS NULL`
      )
      .run(newTokenHash, oldTokenHash);
    return result.changes > 0;
  }

  revokeRefreshFamily(familyId: string, at: number): void {
    this.db
      .query(
        `UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?)
         WHERE family_id = ?`
      )
      .run(at, familyId);
  }

  revokeRefreshFamilyAndSession(
    familyId: string,
    sessionId: string,
    at: number
  ): void {
    this.transaction(() => {
      this.revokeRefreshFamily(familyId, at);
      this.revokeSession(sessionId, at);
    });
  }

  revokeRefreshTokensBySession(sessionId: string, at: number): void {
    this.db
      .query(
        `UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?)
         WHERE session_id = ?`
      )
      .run(at, sessionId);
  }

  revokeUserTenantSessions(userId: string, tenantId: string, at: number): void {
    this.db
      .query(
        `UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?)
         WHERE session_id IN (
           SELECT id FROM sessions
           WHERE user_id = ? AND active_tenant_id = ?
         )`
      )
      .run(at, userId, tenantId);
    this.db
      .query(
        `UPDATE sessions SET revoked_at = COALESCE(revoked_at, ?)
         WHERE user_id = ? AND active_tenant_id = ?`
      )
      .run(at, userId, tenantId);
  }

  revokeSessionAndRefresh(sessionId: string, at: number): void {
    this.transaction(() => {
      this.revokeRefreshTokensBySession(sessionId, at);
      this.revokeSession(sessionId, at);
    });
  }

  revokeJti(jti: string, expiresAt: number): void {
    this.db
      .query(
        `INSERT INTO revoked_jtis (jti, expires_at) VALUES (?, ?)
         ON CONFLICT(jti) DO UPDATE SET expires_at = excluded.expires_at`
      )
      .run(jti, expiresAt);
  }

  isJtiRevoked(jti: string): boolean {
    const row = this.db
      .query(`SELECT 1 AS found FROM revoked_jtis WHERE jti = ?`)
      .get(jti) as { found: number } | null;
    return Boolean(row);
  }

  consumeRateLimit(
    key: string,
    limit: number,
    windowMs: number,
    now: number
  ): { allowed: boolean; retryAfterSeconds: number } {
    if (!Number.isFinite(limit) || limit <= 0) {
      return { allowed: true, retryAfterSeconds: 0 };
    }
    const safeWindowMs = Math.max(1000, windowMs);
    return this.transaction(() => {
      const row = this.db
        .query(
          `SELECT count, reset_at AS resetAt FROM rate_limit_buckets WHERE key = ?`
        )
        .get(key) as { count: number; resetAt: number } | null;
      if (!row || Number(row.resetAt) <= now) {
        this.db
          .query(
            `INSERT INTO rate_limit_buckets (key, count, reset_at)
             VALUES (?, 1, ?)
             ON CONFLICT(key) DO UPDATE SET
               count = 1,
               reset_at = excluded.reset_at`
          )
          .run(key, now + safeWindowMs);
        this.db
          .query(`DELETE FROM rate_limit_buckets WHERE reset_at <= ?`)
          .run(now);
        return { allowed: true, retryAfterSeconds: 0 };
      }
      if (Number(row.count) >= limit) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(
            1,
            Math.ceil((Number(row.resetAt) - now) / 1000)
          ),
        };
      }
      this.db
        .query(`UPDATE rate_limit_buckets SET count = count + 1 WHERE key = ?`)
        .run(key);
      return { allowed: true, retryAfterSeconds: 0 };
    });
  }

  revokeAllUserSessions(userId: string, at: number): number {
    return this.transaction(() => {
      const sessionsResult = this.db
        .query(
          `UPDATE sessions SET revoked_at = COALESCE(revoked_at, ?)
           WHERE user_id = ? AND revoked_at IS NULL`
        )
        .run(at, userId);
      this.db
        .query(
          `UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?)
           WHERE user_id = ? AND revoked_at IS NULL`
        )
        .run(at, userId);
      return Number(sessionsResult.changes);
    });
  }

  revokeAllUserWebSessions(userId: string, at: number): number {
    const result = this.db
      .query(
        `UPDATE web_sessions SET revoked_at = COALESCE(revoked_at, ?)
         WHERE user_id = ? AND revoked_at IS NULL`
      )
      .run(at, userId);
    return Number(result.changes);
  }

  purgeExpired(
    now: number,
    retentionMs = 7 * 24 * 60 * 60 * 1000
  ): {
    authCodes: number;
    deviceCodes: number;
    webSessions: number;
    refreshTokens: number;
    sessions: number;
    revokedJtis: number;
    emailTokens: number;
    mfaChallenges: number;
    rateLimits: number;
    emailOutbox: number;
    passkeyChallenges: number;
    idempotencyKeys: number;
  } {
    const cutoff = now - retentionMs;
    return this.transaction(() => {
      const authCodes = Number(
        this.db
          .query(`DELETE FROM auth_codes WHERE expires_at < ?`)
          .run(now).changes
      );
      const deviceCodes = Number(
        this.db
          .query(`DELETE FROM device_codes WHERE expires_at < ?`)
          .run(now).changes
      );
      const webSessions = Number(
        this.db
          .query(
            `DELETE FROM web_sessions
             WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)`
          )
          .run(now, cutoff).changes
      );
      const refreshTokens = Number(
        this.db
          .query(
            `DELETE FROM refresh_tokens
             WHERE expires_at < ? OR absolute_expires_at < ?
                OR (revoked_at IS NOT NULL AND revoked_at < ?)`
          )
          .run(now, now, cutoff).changes
      );
      const sessions = Number(
        this.db
          .query(
            `DELETE FROM sessions
             WHERE revoked_at IS NOT NULL AND revoked_at < ?`
          )
          .run(cutoff).changes
      );
      const revokedJtis = Number(
        this.db
          .query(`DELETE FROM revoked_jtis WHERE expires_at < ?`)
          .run(now).changes
      );
      const emailTokens = Number(
        this.db
          .query(
            `DELETE FROM email_tokens
             WHERE expires_at < ? OR (used_at IS NOT NULL AND used_at < ?)`
          )
          .run(now, cutoff).changes
      );
      const mfaChallenges = Number(
        this.db
          .query(
            `DELETE FROM mfa_challenges
             WHERE expires_at < ? OR (used_at IS NOT NULL AND used_at < ?)`
          )
          .run(now, cutoff).changes
      );
      const rateLimits = Number(
        this.db
          .query(`DELETE FROM rate_limit_buckets WHERE reset_at <= ?`)
          .run(now).changes
      );
      const emailOutbox = Number(
        this.db
          .query(
            `DELETE FROM email_outbox
             WHERE (status = 'delivered' AND delivered_at IS NOT NULL AND delivered_at < ?)
                OR (status = 'failed' AND created_at < ?)`
          )
          .run(cutoff, cutoff).changes
      );
      const passkeyChallenges = Number(
        this.db
          .query(
            `DELETE FROM passkey_challenges
             WHERE expires_at < ? OR (used_at IS NOT NULL AND used_at < ?)`
          )
          .run(now, cutoff).changes
      );
      const idempotencyKeys = Number(
        this.db
          .query(`DELETE FROM idempotency_keys WHERE expires_at < ?`)
          .run(now).changes
      );
      return {
        authCodes,
        deviceCodes,
        webSessions,
        refreshTokens,
        sessions,
        revokedJtis,
        emailTokens,
        mfaChallenges,
        rateLimits,
        emailOutbox,
        passkeyChallenges,
        idempotencyKeys,
      };
    });
  }

  insertDeviceCode(record: DeviceCodeRecord): void {
    this.db
      .query(
        `INSERT INTO device_codes
          (device_code_hash, user_code, client_id, scope, interval_seconds, expires_at, created_at, approved_by, approved_at, denied_at, used_at, last_polled_at, tenant_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.deviceCodeHash,
        record.userCode,
        record.clientId,
        record.scope,
        record.intervalSeconds,
        record.expiresAt,
        record.createdAt,
        record.approvedBy,
        record.approvedAt,
        record.deniedAt,
        record.usedAt,
        record.lastPolledAt,
        record.tenantId
      );
  }

  findDeviceCodeByHash(hash: string): DeviceCodeRecord | null {
    const row = this.db
      .query(
        `SELECT device_code_hash AS deviceCodeHash, user_code AS userCode,
                client_id AS clientId, scope, interval_seconds AS intervalSeconds,
                expires_at AS expiresAt, created_at AS createdAt,
                approved_by AS approvedBy, approved_at AS approvedAt,
                denied_at AS deniedAt, used_at AS usedAt,
                last_polled_at AS lastPolledAt, tenant_id AS tenantId
         FROM device_codes WHERE device_code_hash = ?`
      )
      .get(hash);
    return (row as DeviceCodeRecord | null) ?? null;
  }

  findDeviceCodeByUserCode(userCode: string): DeviceCodeRecord | null {
    const row = this.db
      .query(
        `SELECT device_code_hash AS deviceCodeHash, user_code AS userCode,
                client_id AS clientId, scope, interval_seconds AS intervalSeconds,
                expires_at AS expiresAt, created_at AS createdAt,
                approved_by AS approvedBy, approved_at AS approvedAt,
                denied_at AS deniedAt, used_at AS usedAt,
                last_polled_at AS lastPolledAt, tenant_id AS tenantId
         FROM device_codes WHERE user_code = ?`
      )
      .get(userCode);
    return (row as DeviceCodeRecord | null) ?? null;
  }

  approveDeviceCode(
    hash: string,
    userId: string,
    tenantId: string,
    at: number
  ): boolean {
    const result = this.db
      .query(
        `UPDATE device_codes
         SET approved_by = ?, approved_at = ?, tenant_id = ?
         WHERE device_code_hash = ? AND approved_at IS NULL
           AND denied_at IS NULL AND used_at IS NULL`
      )
      .run(userId, at, tenantId, hash);
    return result.changes > 0;
  }

  denyDeviceCode(hash: string, at: number): boolean {
    const result = this.db
      .query(
        `UPDATE device_codes SET denied_at = ?
         WHERE device_code_hash = ? AND approved_at IS NULL
           AND denied_at IS NULL AND used_at IS NULL`
      )
      .run(at, hash);
    return result.changes > 0;
  }

  consumeDeviceCode(hash: string, at: number): boolean {
    const result = this.db
      .query(
        `UPDATE device_codes SET used_at = ?
         WHERE device_code_hash = ? AND used_at IS NULL
           AND approved_at IS NOT NULL AND denied_at IS NULL`
      )
      .run(at, hash);
    return result.changes > 0;
  }

  updateDevicePolledAt(hash: string, at: number): void {
    this.db
      .query(`UPDATE device_codes SET last_polled_at = ? WHERE device_code_hash = ?`)
      .run(at, hash);
  }

  insertWebSession(session: {
    tokenHash: string;
    userId: string;
    csrfTokenHash: string;
    createdAt: number;
    expiresAt: number;
  }): void {
    this.db
      .query(
        `INSERT INTO web_sessions (token_hash, user_id, csrf_token_hash, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(
        session.tokenHash,
        session.userId,
        session.csrfTokenHash,
        session.createdAt,
        session.expiresAt
      );
  }

  findWebSession(tokenHash: string): WebSessionRecord | null {
    const row = this.db
      .query(
        `SELECT token_hash AS tokenHash, user_id AS userId,
                csrf_token_hash AS csrfTokenHash, created_at AS createdAt,
                expires_at AS expiresAt, revoked_at AS revokedAt
         FROM web_sessions WHERE token_hash = ?`
      )
      .get(tokenHash);
    return (row as WebSessionRecord | null) ?? null;
  }

  revokeWebSession(tokenHash: string, at: number): void {
    this.db
      .query(
        `UPDATE web_sessions SET revoked_at = COALESCE(revoked_at, ?)
         WHERE token_hash = ?`
      )
      .run(at, tokenHash);
  }

  insertAuditEvent(event: AuditEventInput): void {
    const previous = this.db
      .query(
        `SELECT event_hash AS eventHash FROM audit_events
         ORDER BY rowid DESC LIMIT 1`
      )
      .get() as { eventHash: string } | null;
    const prevHash = previous?.eventHash ?? 'GENESIS';
    const eventHash = sha256Hex(`${prevHash}|${auditEventPayload(event)}`);
    this.db
      .query(
        `INSERT INTO audit_events
          (id, occurred_at, actor_type, actor_id, tenant_id, action, resource_type, resource_id, result, request_id, client_id, reason_code, prev_hash, event_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        event.id,
        event.occurredAt,
        event.actorType,
        event.actorId,
        event.tenantId,
        event.action,
        event.resourceType,
        event.resourceId,
        event.result,
        event.requestId,
        event.clientId,
        event.reasonCode,
        prevHash,
        eventHash
      );
  }

  findIdempotencyKey(
    scope: string,
    key: string
  ): IdempotencyRecord | null {
    const row = this.db
      .query(
        `SELECT scope, key, request_hash AS requestHash,
                status_code AS statusCode, response_body AS responseBody,
                created_at AS createdAt, expires_at AS expiresAt
         FROM idempotency_keys WHERE scope = ? AND key = ?`
      )
      .get(scope, key);
    return (row as IdempotencyRecord | null) ?? null;
  }

  insertIdempotencyKey(record: IdempotencyRecord): void {
    this.db
      .query(
        `INSERT INTO idempotency_keys
          (scope, key, request_hash, status_code, response_body, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.scope,
        record.key,
        record.requestHash,
        record.statusCode,
        record.responseBody,
        record.createdAt,
        record.expiresAt
      );
  }

  deleteIdempotencyKey(scope: string, key: string): void {
    this.db
      .query(`DELETE FROM idempotency_keys WHERE scope = ? AND key = ?`)
      .run(scope, key);
  }

  insertPasskey(record: PasskeyRecord): void {
    this.db
      .query(
        `INSERT INTO passkeys
          (credential_id, user_id, public_key_jwk, algorithm, sign_count, transports, name, created_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.credentialId,
        record.userId,
        record.publicKeyJwk,
        record.algorithm,
        record.signCount,
        record.transports,
        record.name,
        record.createdAt,
        record.lastUsedAt
      );
  }

  listPasskeys(userId: string): PasskeyRecord[] {
    return this.db
      .query(
        `SELECT credential_id AS credentialId, user_id AS userId,
                public_key_jwk AS publicKeyJwk, algorithm,
                sign_count AS signCount, transports, name,
                created_at AS createdAt, last_used_at AS lastUsedAt
         FROM passkeys WHERE user_id = ?
         ORDER BY created_at ASC, credential_id ASC`
      )
      .all(userId) as PasskeyRecord[];
  }

  findPasskey(credentialId: string): PasskeyRecord | null {
    const row = this.db
      .query(
        `SELECT credential_id AS credentialId, user_id AS userId,
                public_key_jwk AS publicKeyJwk, algorithm,
                sign_count AS signCount, transports, name,
                created_at AS createdAt, last_used_at AS lastUsedAt
         FROM passkeys WHERE credential_id = ?`
      )
      .get(credentialId);
    return (row as PasskeyRecord | null) ?? null;
  }

  countPasskeys(userId: string): number {
    const row = this.db
      .query(`SELECT COUNT(*) AS count FROM passkeys WHERE user_id = ?`)
      .get(userId) as { count: number };
    return Number(row.count);
  }

  updatePasskeyUsage(
    credentialId: string,
    signCount: number,
    at: number
  ): void {
    this.db
      .query(
        `UPDATE passkeys SET sign_count = ?, last_used_at = ? WHERE credential_id = ?`
      )
      .run(signCount, at, credentialId);
  }

  deletePasskey(userId: string, credentialId: string): boolean {
    const result = this.db
      .query(
        `DELETE FROM passkeys WHERE user_id = ? AND credential_id = ?`
      )
      .run(userId, credentialId);
    return result.changes > 0;
  }

  insertPasskeyChallenge(challenge: PasskeyChallengeRecord): void {
    this.db
      .query(
        `INSERT INTO passkey_challenges
          (token_hash, user_id, challenge, purpose, mfa_challenge_hash, expires_at, used_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        challenge.tokenHash,
        challenge.userId,
        challenge.challenge,
        challenge.purpose,
        challenge.mfaChallengeHash,
        challenge.expiresAt,
        challenge.usedAt,
        challenge.createdAt
      );
  }

  findPasskeyChallenge(tokenHash: string): PasskeyChallengeRecord | null {
    const row = this.db
      .query(
        `SELECT token_hash AS tokenHash, user_id AS userId, challenge, purpose,
                mfa_challenge_hash AS mfaChallengeHash, expires_at AS expiresAt,
                used_at AS usedAt, created_at AS createdAt
         FROM passkey_challenges WHERE token_hash = ?`
      )
      .get(tokenHash);
    return (row as PasskeyChallengeRecord | null) ?? null;
  }

  consumePasskeyChallenge(tokenHash: string, at: number): boolean {
    const result = this.db
      .query(
        `UPDATE passkey_challenges SET used_at = ?
         WHERE token_hash = ? AND used_at IS NULL AND expires_at >= ?`
      )
      .run(at, tokenHash, at);
    return result.changes > 0;
  }

  verifyAuditChain(): {
    valid: boolean;
    checked: number;
    brokenEventId?: string;
  } {
    const rows = this.db
      .query(
        `SELECT id, occurred_at AS occurredAt, actor_type AS actorType,
                actor_id AS actorId, tenant_id AS tenantId, action,
                resource_type AS resourceType, resource_id AS resourceId,
                result, request_id AS requestId, client_id AS clientId,
                reason_code AS reasonCode, prev_hash AS prevHash,
                event_hash AS eventHash
         FROM audit_events ORDER BY rowid ASC`
      )
      .all() as Array<
      AuditEventInput & { prevHash: string | null; eventHash: string }
    >;
    let previousHash = 'GENESIS';
    let checked = 0;
    for (const row of rows) {
      checked += 1;
      const expected = sha256Hex(
        `${previousHash}|${auditEventPayload(row)}`
      );
      if (row.prevHash !== previousHash || row.eventHash !== expected) {
        return { valid: false, checked, brokenEventId: row.id };
      }
      previousHash = row.eventHash;
    }
    return { valid: true, checked };
  }

  listAuditEvents(tenantId: string, limit = 100): AuditEventInput[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    return this.db
      .query(
        `SELECT id, occurred_at AS occurredAt, actor_type AS actorType,
                actor_id AS actorId, tenant_id AS tenantId, action,
                resource_type AS resourceType, resource_id AS resourceId,
                result, request_id AS requestId, client_id AS clientId,
                reason_code AS reasonCode
         FROM audit_events WHERE tenant_id = ?
         ORDER BY occurred_at DESC, id DESC LIMIT ?`
      )
      .all(tenantId, safeLimit) as AuditEventInput[];
  }

  listAuditEventsAfterSeq(seq: number, limit: number): AuditEventWithSeq[] {
    return this.db
      .query(
        `SELECT rowid AS seq, id, occurred_at AS occurredAt,
                actor_type AS actorType, actor_id AS actorId,
                tenant_id AS tenantId, action,
                resource_type AS resourceType, resource_id AS resourceId,
                result, request_id AS requestId, client_id AS clientId,
                reason_code AS reasonCode, prev_hash AS prevHash,
                event_hash AS eventHash
         FROM audit_events
         WHERE rowid > ?
         ORDER BY rowid ASC LIMIT ?`
      )
      .all(seq, limit) as AuditEventWithSeq[];
  }

  getAuditExportState(): {
    lastSeq: number;
    updatedAt: number;
  } | null {
    const row = this.db
      .query(
        `SELECT last_seq AS lastSeq, updated_at AS updatedAt
         FROM audit_export_state WHERE id = 'default'`
      )
      .get() as { lastSeq: number; updatedAt: number } | null;
    return row ?? null;
  }

  setAuditExportState(lastSeq: number, at: number): void {
    this.db
      .query(
        `INSERT INTO audit_export_state (id, last_seq, updated_at)
         VALUES ('default', ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           last_seq = excluded.last_seq,
           updated_at = excluded.updated_at`
      )
      .run(lastSeq, at);
  }

  listAllAuditEventsPage(options: {
    tenantId?: string;
    limit: number;
    cursor?: { occurredAt: number; id: string };
  }): AuditEventExport[] {
    let sql = `SELECT id, occurred_at AS occurredAt, actor_type AS actorType,
                      actor_id AS actorId, tenant_id AS tenantId, action,
                      resource_type AS resourceType, resource_id AS resourceId,
                      result, request_id AS requestId, client_id AS clientId,
                      reason_code AS reasonCode, prev_hash AS prevHash,
                      event_hash AS eventHash
               FROM audit_events WHERE 1 = 1`;
    const params: Array<string | number> = [];
    if (options.tenantId) {
      sql += ` AND tenant_id = ?`;
      params.push(options.tenantId);
    }
    if (options.cursor) {
      sql += ` AND (occurred_at < ? OR (occurred_at = ? AND id < ?))`;
      params.push(
        options.cursor.occurredAt,
        options.cursor.occurredAt,
        options.cursor.id
      );
    }
    sql += ` ORDER BY occurred_at DESC, id DESC LIMIT ?`;
    params.push(options.limit);
    return this.db.query(sql).all(...params) as AuditEventExport[];
  }

  listAuditEventsPage(
    tenantId: string,
    limit: number,
    cursor?: { occurredAt: number; id: string }
  ): AuditEventInput[] {
    if (cursor) {
      return this.db
        .query(
          `SELECT id, occurred_at AS occurredAt, actor_type AS actorType,
                  actor_id AS actorId, tenant_id AS tenantId, action,
                  resource_type AS resourceType, resource_id AS resourceId,
                  result, request_id AS requestId, client_id AS clientId,
                  reason_code AS reasonCode
           FROM audit_events
           WHERE tenant_id = ?
             AND (occurred_at < ? OR (occurred_at = ? AND id < ?))
           ORDER BY occurred_at DESC, id DESC LIMIT ?`
        )
        .all(
          tenantId,
          cursor.occurredAt,
          cursor.occurredAt,
          cursor.id,
          limit
        ) as AuditEventInput[];
    }
    return this.db
      .query(
        `SELECT id, occurred_at AS occurredAt, actor_type AS actorType,
                actor_id AS actorId, tenant_id AS tenantId, action,
                resource_type AS resourceType, resource_id AS resourceId,
                result, request_id AS requestId, client_id AS clientId,
                reason_code AS reasonCode
         FROM audit_events WHERE tenant_id = ?
         ORDER BY occurred_at DESC, id DESC LIMIT ?`
      )
      .all(tenantId, limit) as AuditEventInput[];
  }
}
