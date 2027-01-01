import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { pkceChallengeS256 } from '../src/crypto';
import { createHttpApp } from '../src/httpApp';

function setup() {
  const core = new CloudAuth({
    dbPath: ':memory:',
    config: { issuer: 'https://auth.test', exposeInvitationToken: true },
  });
  return { core, app: createHttpApp(core) };
}

function cookieFrom(response: Response): string {
  return (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

async function register(
  app: ReturnType<typeof createHttpApp>,
  email: string
): Promise<{ cookie: string; body: any }> {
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
  return { cookie: cookieFrom(response), body: (await response.json()) as any };
}

async function accessToken(
  app: ReturnType<typeof createHttpApp>,
  cookie: string
): Promise<string> {
  const verifier = 'a'.repeat(43);
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: 'liri-desktop',
    redirect_uri: 'http://127.0.0.1:43210/callback',
    scope: 'openid profile offline_access cloud.api',
    state: 'state-1',
    nonce: 'nonce-1',
    code_challenge: pkceChallengeS256(verifier),
    code_challenge_method: 'S256',
  });
  const authorize = await app.handle(
    new Request(`https://auth.test/oauth/authorize?${params.toString()}`, {
      headers: { cookie },
    })
  );
  const code = new URL(
    authorize.headers.get('location') ?? ''
  ).searchParams.get('code');
  const tokenResponse = await app.handle(
    new Request('https://auth.test/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code ?? '',
        client_id: 'liri-desktop',
        redirect_uri: 'http://127.0.0.1:43210/callback',
        code_verifier: verifier,
      }).toString(),
    })
  );
  expect(tokenResponse.status).toBe(200);
  return ((await tokenResponse.json()) as any).access_token;
}

function bearer(
  app: ReturnType<typeof createHttpApp>,
  method: string,
  path: string,
  token: string,
  body?: unknown
): Promise<Response> {
  return app.handle(
    new Request(`https://auth.test${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
  );
}

describe('tenant data export', () => {
  it('exports tenant data without invitation token hashes and enforces owner isolation', async () => {
    const { core, app } = setup();
    const alice = await register(app, 'alice@example.test');
    const token = await accessToken(app, alice.cookie);
    const tenantId = alice.body.tenant.id as string;
    const workspaceResponse = await bearer(
      app,
      'POST',
      '/v1/workspaces',
      token,
      { name: 'Docs' }
    );
    const workspace = ((await workspaceResponse.json()) as any).workspace;
    await bearer(app, 'POST', '/v1/sessions', token, {
      title: 'Chat',
      workspace_id: workspace.id,
      content: { text: 'hello' },
    });
    const invite = await bearer(
      app,
      'POST',
      `/v1/tenants/${tenantId}/invitations`,
      token,
      { email: 'bob@example.test', role: 'member' }
    );
    expect(invite.status).toBe(201);

    const exported = await bearer(
      app,
      'GET',
      `/v1/tenants/${tenantId}/export`,
      token
    );
    expect(exported.status).toBe(200);
    const body = (await exported.json()) as any;
    expect(body.tenant.id).toBe(tenantId);
    expect(body.members).toHaveLength(1);
    expect(body.invitations).toHaveLength(1);
    expect(body.workspaces).toHaveLength(1);
    expect(body.cloudSessions).toHaveLength(1);
    expect(body.cloudSessions[0].content.text).toBe('hello');
    expect(body.quota.monthlyTokenLimit).toBeGreaterThan(0);
    expect(body.usage.totalQuantity).toBe(0);
    expect(Array.isArray(body.invoices)).toBe(true);
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('tokenHash');
    expect(serialized).not.toContain('passwordHash');

    const bob = await register(app, 'bob@example.test');
    const bobToken = await accessToken(app, bob.cookie);
    const cross = await bearer(
      app,
      'GET',
      `/v1/tenants/${tenantId}/export`,
      bobToken
    );
    expect(cross.status).toBe(403);

    let memberDenied = false;
    try {
      core.tenantService.exportTenantData(tenantId, bob.body.user.id);
    } catch (error) {
      memberDenied = (error as { status?: number }).status === 403;
    }
    expect(memberDenied).toBe(true);
  });
});
