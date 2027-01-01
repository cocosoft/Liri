import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { sha256Hex } from '../src/crypto';
import { createHttpApp } from '../src/httpApp';

function setup() {
  let now = 1_800_000_000_000;
  const core = new CloudAuth({
    dbPath: ':memory:',
    now: () => now,
    config: {
      issuer: 'https://auth.test',
      adminTokenHash: sha256Hex('admin-secret'),
    },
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
  email: string,
  name: string
): Promise<void> {
  const response = await app.handle(
    new Request('https://auth.test/v1/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email,
        password: 'correct-password',
        name,
      }),
    })
  );
  expect(response.status).toBe(201);
}

function adminGet(
  app: ReturnType<typeof createHttpApp>,
  path: string
): Promise<Response> {
  return app.handle(
    new Request(`https://auth.test${path}`, {
      headers: { authorization: 'Bearer admin-secret' },
    })
  );
}

describe('admin directory', () => {
  it('searches and paginates users and tenants without secrets', async () => {
    const { app, advance } = setup();
    const unauthorized = await app.handle(
      new Request('https://auth.test/admin/users')
    );
    expect(unauthorized.status).toBe(401);

    await register(app, 'alice@example.test', 'Alice');
    advance(1);
    await register(app, 'bob@example.test', 'Bob');

    const firstPage = await adminGet(app, '/admin/users?limit=1');
    expect(firstPage.status).toBe(200);
    const firstBody = (await firstPage.json()) as any;
    expect(firstBody.users).toHaveLength(1);
    expect(typeof firstBody.nextCursor).toBe('string');
    expect(JSON.stringify(firstBody)).not.toContain('passwordHash');
    expect(JSON.stringify(firstBody)).not.toContain('correct-password');
    const secondPage = await adminGet(
      app,
      `/admin/users?limit=1&cursor=${encodeURIComponent(firstBody.nextCursor)}`
    );
    const secondBody = (await secondPage.json()) as any;
    expect(secondBody.users).toHaveLength(1);
    expect(secondBody.nextCursor).toBeNull();

    const search = await adminGet(app, '/admin/users?q=alice');
    const searchBody = (await search.json()) as any;
    expect(searchBody.users).toHaveLength(1);
    expect(searchBody.users[0].email).toBe('alice@example.test');
    expect(searchBody.users[0].emailVerified).toBe(false);

    const tenants = await adminGet(app, '/admin/tenants?q=alice');
    expect(tenants.status).toBe(200);
    const tenantsBody = (await tenants.json()) as any;
    expect(tenantsBody.tenants).toHaveLength(0);
    const allTenants = await adminGet(app, '/admin/tenants');
    const allBody = (await allTenants.json()) as any;
    expect(allBody.tenants).toHaveLength(2);
    expect(allBody.tenants[0].memberCount).toBe(1);
  });
});
