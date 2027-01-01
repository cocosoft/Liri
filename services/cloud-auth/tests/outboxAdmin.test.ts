import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { sha256Hex } from '../src/crypto';
import type { EmailSender } from '../src/email';
import {
  OutboxEmailSender,
  flushEmailOutbox,
} from '../src/emailOutbox';
import { createHttpApp } from '../src/httpApp';

function setup(adminToken?: string) {
  let now = 1_800_000_000_000;
  const core = new CloudAuth({
    dbPath: ':memory:',
    now: () => now,
    config: {
      issuer: 'https://auth.test',
      ...(adminToken ? { adminTokenHash: sha256Hex(adminToken) } : {}),
    },
  });
  const app = createHttpApp(core);
  return { core, app };
}

describe('email outbox admin endpoints', () => {
  it('lists failed messages without payload, requeues and delivers them', async () => {
    const { core, app } = setup('admin-secret');
    const outbox = new OutboxEmailSender(core.store, core.dataKey, core.now);
    await outbox.sendEmailVerification({
      to: 'alice@example.test',
      name: 'Alice',
      token: 'verify-secret-token',
      expiresAt: 1_800_000_100_000,
    });
    const failing: EmailSender = {
      async sendInvitation() {},
      async sendEmailVerification() {
        throw new Error('provider down');
      },
    };
    await flushEmailOutbox(core.store, core.dataKey, failing, core.now, {
      maxAttempts: 1,
    });

    const disabled = setup();
    const disabledResponse = await disabled.app.handle(
      new Request('https://auth.test/admin/email-outbox', {
        headers: { authorization: 'Bearer admin-secret' },
      })
    );
    expect(disabledResponse.status).toBe(503);

    const unauthorized = await app.handle(
      new Request('https://auth.test/admin/email-outbox', {
        headers: { authorization: 'Bearer wrong' },
      })
    );
    expect(unauthorized.status).toBe(401);

    const list = await app.handle(
      new Request('https://auth.test/admin/email-outbox?status=failed', {
        headers: { authorization: 'Bearer admin-secret' },
      })
    );
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as any;
    expect(listBody.messages).toHaveLength(1);
    expect(listBody.messages[0].status).toBe('failed');
    const serialized = JSON.stringify(listBody);
    expect(serialized).not.toContain('verify-secret-token');
    expect(serialized).not.toContain('payload');
    const id = listBody.messages[0].id as string;

    const retry = await app.handle(
      new Request(`https://auth.test/admin/email-outbox/${id}/retry`, {
        method: 'POST',
        headers: { authorization: 'Bearer admin-secret' },
      })
    );
    expect(retry.status).toBe(200);

    const delivered: string[] = [];
    const success: EmailSender = {
      async sendInvitation() {},
      async sendEmailVerification(input) {
        delivered.push(input.token);
      },
    };
    const flushed = await flushEmailOutbox(
      core.store,
      core.dataKey,
      success,
      core.now
    );
    expect(flushed.delivered).toBe(1);
    expect(delivered).toEqual(['verify-secret-token']);

    const deliveredList = await app.handle(
      new Request('https://auth.test/admin/email-outbox?status=delivered', {
        headers: { authorization: 'Bearer admin-secret' },
      })
    );
    const deliveredBody = (await deliveredList.json()) as any;
    expect(deliveredBody.messages[0].status).toBe('delivered');
  });
});
