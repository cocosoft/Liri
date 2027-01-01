import { describe, expect, it } from 'bun:test';
import {
  exportAuditBatch,
  sendAuditExportWebhook,
} from '../src/auditExport';
import { CloudAuth } from '../src/cloudAuth';
import { createHttpApp } from '../src/httpApp';

function setup() {
  let now = 1_800_000_000_000;
  const core = new CloudAuth({
    dbPath: ':memory:',
    now: () => now,
    config: { issuer: 'https://auth.test' },
  });
  return {
    core,
    app: createHttpApp(core),
    advance: (ms: number) => {
      now += ms;
    },
  };
}

async function register(
  app: ReturnType<typeof createHttpApp>,
  email: string
): Promise<void> {
  const response = await app.handle(
    new Request('https://auth.test/v1/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email,
        password: 'correct-password',
        name: 'User',
      }),
    })
  );
  expect(response.status).toBe(201);
}

describe('audit external export', () => {
  it('exports batches in order, advances cursor and retries without skipping on failure', async () => {
    const { core, app, advance } = setup();
    await register(app, 'alice@example.test');
    advance(1);
    await register(app, 'bob@example.test');

    const firstBatch: unknown[] = [];
    const first = await exportAuditBatch(
      core.store,
      async (events) => {
        firstBatch.push(...events);
      },
      { limit: 2, now: core.now }
    );
    expect(first.exported).toBe(2);
    expect(first.lastSeq).not.toBeNull();
    const seqAfterFirst = core.store.getAuditExportState()?.lastSeq;
    expect(seqAfterFirst).toBe(first.lastSeq ?? undefined);

    const rest: unknown[] = [];
    for (;;) {
      const result = await exportAuditBatch(
        core.store,
        async (events) => {
          rest.push(...events);
        },
        { limit: 2, now: core.now }
      );
      if (result.exported === 0) break;
    }
    const drainedSeq = core.store.getAuditExportState()?.lastSeq;
    expect(drainedSeq).toBeDefined();
    expect(firstBatch.length + rest.length).toBeGreaterThanOrEqual(3);

    advance(1);
    await register(app, 'carol@example.test');
    let failed = false;
    try {
      await exportAuditBatch(
        core.store,
        async () => {
          throw new Error('webhook down');
        },
        { limit: 100, now: core.now }
      );
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
    expect(core.store.getAuditExportState()?.lastSeq).toBe(drainedSeq);

    const retried: unknown[] = [];
    const retryResult = await exportAuditBatch(
      core.store,
      async (events) => {
        retried.push(...events);
      },
      { limit: 100, now: core.now }
    );
    expect(retryResult.exported).toBeGreaterThan(0);
    expect(retried.length).toBe(retryResult.exported);
    expect(core.store.getAuditExportState()?.lastSeq ?? 0).toBeGreaterThan(
      drainedSeq ?? 0
    );
  });

  it('posts audit batches to a webhook with optional bearer token', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (
      input: string | URL | Request,
      init?: RequestInit
    ) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response('ok', { status: 200 });
    }) as typeof fetch;
    await sendAuditExportWebhook(
      'https://audit.test/hook',
      'audit-secret',
      [
        {
          id: 'audit_1',
          occurredAt: 1_800_000_000_000,
          actorType: 'user',
          actorId: 'user_1',
          tenantId: 'tenant_1',
          action: 'user.register',
          resourceType: 'user',
          resourceId: 'user_1',
          result: 'success',
          requestId: null,
          clientId: null,
          reasonCode: null,
          prevHash: null,
          eventHash: 'hash_1',
        },
      ],
      fetchImpl
    );
    expect(calls).toHaveLength(1);
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer audit-secret');
    const body = JSON.parse(String(calls[0]?.init.body)) as any;
    expect(body.type).toBe('audit.export');
    expect(body.events).toHaveLength(1);
    expect(body.events[0].eventHash).toBe('hash_1');
  });
});
