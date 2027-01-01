import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CloudAuth } from '../src/cloudAuth';
import { createHttpApp } from '../src/httpApp';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('audit integrity and request ids', () => {
  it('threads HTTP requestId into auth audit events and detects audit tampering', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cloud-auth-audit-'));
    dirs.push(dir);
    const dbPath = join(dir, 'audit.sqlite');
    const core = new CloudAuth({
      dbPath,
      config: { issuer: 'https://auth.test' },
    });
    const app = createHttpApp(core);
    const register = await app.handle(
      new Request('https://auth.test/v1/auth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'alice@example.test',
          password: 'correct-password',
          name: 'Alice',
        }),
      })
    );
    expect(register.status).toBe(201);
    const requestId = register.headers.get('x-request-id');
    const body = (await register.json()) as any;
    const events = core.store.listAuditEvents(body.tenant.id);
    const registerEvent = events.find((event) => event.action === 'user.register');
    expect(registerEvent?.requestId).toBe(requestId);
    expect(core.store.verifyAuditChain().valid).toBe(true);
    const checked = core.store.verifyAuditChain().checked;
    expect(checked).toBeGreaterThan(0);
    core.close();

    const db = new Database(dbPath);
    db.run(
      `UPDATE audit_events SET action = 'tampered' WHERE action = 'user.register'`
    );
    db.close();

    const reopened = new CloudAuth({
      dbPath,
      config: { issuer: 'https://auth.test' },
    });
    const verification = reopened.store.verifyAuditChain();
    expect(verification.valid).toBe(false);
    expect(verification.brokenEventId).toBeDefined();
    reopened.close();
  });
});
