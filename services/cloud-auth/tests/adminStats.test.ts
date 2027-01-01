import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { sha256Hex } from '../src/crypto';
import { createHttpApp } from '../src/httpApp';

function setup(adminToken?: string) {
  const core = new CloudAuth({
    dbPath: ':memory:',
    now: () => 1_800_000_000_000,
    config: {
      issuer: 'https://auth.test',
      ...(adminToken ? { adminTokenHash: sha256Hex(adminToken) } : {}),
    },
  });
  return { core, app: createHttpApp(core) };
}

describe('admin stats', () => {
  it('requires admin token and reports resource counts', async () => {
    const { app } = setup('admin-secret');
    const unauthorized = await app.handle(
      new Request('https://auth.test/admin/stats')
    );
    expect(unauthorized.status).toBe(401);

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
    const statsResponse = await app.handle(
      new Request('https://auth.test/admin/stats', {
        headers: { authorization: 'Bearer admin-secret' },
      })
    );
    expect(statsResponse.status).toBe(200);
    const stats = ((await statsResponse.json()) as any).stats;
    expect(stats.users).toBe(1);
    expect(stats.tenants).toBe(1);
    expect(stats.memberships).toBe(1);
    expect(stats.activeWebSessions).toBe(1);
    expect(stats.auditEvents).toBeGreaterThan(0);
    expect(stats.usageEvents).toBe(0);
    expect(stats.invoices).toBe(0);

    const disabled = setup();
    const disabledResponse = await disabled.app.handle(
      new Request('https://auth.test/admin/stats', {
        headers: { authorization: 'Bearer admin-secret' },
      })
    );
    expect(disabledResponse.status).toBe(503);
  });
});
