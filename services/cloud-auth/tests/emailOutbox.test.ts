import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CloudAuth } from '../src/cloudAuth';
import type { EmailSender, InvitationEmailInput } from '../src/email';
import {
  OutboxEmailSender,
  flushEmailOutbox,
} from '../src/emailOutbox';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('encrypted email outbox', () => {
  it('stores encrypted payloads, retries with backoff and marks delivery', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cloud-auth-outbox-'));
    dirs.push(dir);
    const dbPath = join(dir, 'outbox.sqlite');
    let now = 1_800_000_000_000;
    const core = new CloudAuth({
      dbPath,
      now: () => now,
      config: { issuer: 'https://auth.test', exposeInvitationToken: false },
    });
    const outbox = new OutboxEmailSender(core.store, core.dataKey, core.now);
    await outbox.sendInvitation({
      to: 'bob@example.test',
      tenantName: 'Acme',
      inviterName: 'Alice',
      role: 'member',
      token: 'secret-invite-token',
      expiresAt: now + 60_000,
    });

    const db = new Database(dbPath);
    const raw = db
      .query(
        `SELECT payload_encrypted AS payload, attempts, status FROM email_outbox`
      )
      .get() as { payload: string; attempts: number; status: string };
    db.close();
    expect(raw.status).toBe('pending');
    expect(raw.attempts).toBe(0);
    expect(raw.payload).not.toContain('secret-invite-token');
    expect(raw.payload).not.toContain('bob@example.test');

    const delivered: InvitationEmailInput[] = [];
    let attempts = 0;
    const transport: EmailSender = {
      async sendInvitation(input) {
        attempts += 1;
        if (attempts === 1) throw new Error('temporary provider outage');
        delivered.push(input);
      },
    };

    const first = await flushEmailOutbox(
      core.store,
      core.dataKey,
      transport,
      core.now,
      { maxAttempts: 3 }
    );
    expect(first.retried).toBe(1);
    expect(first.delivered).toBe(0);
    expect(attempts).toBe(1);

    const dbAfterRetry = new Database(dbPath);
    const pending = dbAfterRetry
      .query(
        `SELECT attempts, next_attempt_at AS nextAttemptAt, last_error AS lastError
         FROM email_outbox`
      )
      .get() as {
      attempts: number;
      nextAttemptAt: number;
      lastError: string;
    };
    dbAfterRetry.close();
    expect(pending.attempts).toBe(1);
    expect(pending.nextAttemptAt).toBeGreaterThan(now);
    expect(pending.lastError).toContain('temporary provider outage');

    now += 60_001;
    const second = await flushEmailOutbox(
      core.store,
      core.dataKey,
      transport,
      core.now,
      { maxAttempts: 3 }
    );
    expect(second.delivered).toBe(1);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.token).toBe('secret-invite-token');

    const dbFinal = new Database(dbPath);
    const status = dbFinal
      .query(`SELECT status FROM email_outbox`)
      .get() as { status: string };
    dbFinal.close();
    expect(status.status).toBe('delivered');

    await outbox.sendEmailVerification({
      to: 'alice@example.test',
      name: 'Alice',
      token: 'verify-token',
      expiresAt: now + 60_000,
    });
    const failing: EmailSender = {
      async sendInvitation() {},
      async sendEmailVerification() {
        throw new Error('permanent provider outage');
      },
    };
    const failed = await flushEmailOutbox(
      core.store,
      core.dataKey,
      failing,
      core.now,
      { maxAttempts: 1 }
    );
    expect(failed.failed).toBe(1);
    const dbFailed = new Database(dbPath);
    const failedRow = dbFailed
      .query(
        `SELECT status, attempts FROM email_outbox
         WHERE status = 'failed'`
      )
      .get() as { status: string; attempts: number } | null;
    dbFailed.close();
    expect(failedRow?.status).toBe('failed');
    expect(failedRow?.attempts).toBe(1);
    core.close();
  });
});
