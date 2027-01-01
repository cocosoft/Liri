import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { pkceChallengeS256 } from '../src/crypto';
import { createHttpApp } from '../src/httpApp';

function setup() {
  let now = 1_800_000_000_000;
  const core = new CloudAuth({
    dbPath: ':memory:',
    now: () => now,
    config: {
      issuer: 'https://auth.test',
      defaultMonthlyTokenLimit: 1000,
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

describe('tenant quota and usage', () => {
  it('records usage, rejects over-quota usage, enforces roles and resets window', async () => {
    const { core, app, advance } = setup();
    const alice = await register(app, 'alice@example.test');
    const token = await accessToken(app, alice.cookie);
    const tenantId = alice.body.tenant.id as string;
    const userId = alice.body.user.id as string;

    const initial = await bearer(app, 'GET', '/v1/quota', token);
    expect(initial.status).toBe(200);
    const initialQuota = ((await initial.json()) as any).quota;
    expect(initialQuota.monthlyTokenLimit).toBe(1000);
    expect(initialQuota.usedTokens).toBe(0);
    expect(initialQuota.remainingTokens).toBe(1000);

    const updated = await bearer(app, 'PUT', '/v1/quota', token, {
      monthly_token_limit: 100,
    });
    expect(updated.status).toBe(200);
    expect(((await updated.json()) as any).quota.remainingTokens).toBe(100);

    const first = core.quotaService.recordUsage({
      tenantId,
      userId,
      metric: 'tokens',
      quantity: 40,
    });
    expect(first.quota.usedTokens).toBe(40);
    expect(first.quota.remainingTokens).toBe(60);

    let overQuota: { status?: number; code?: string } | null = null;
    try {
      core.quotaService.recordUsage({ tenantId, userId, quantity: 70 });
    } catch (error) {
      overQuota = error as { status?: number; code?: string };
    }
    expect(overQuota?.status).toBe(429);
    expect(overQuota?.code).toBe('QUOTA_EXCEEDED');

    const usage = await bearer(app, 'GET', '/v1/usage?limit=1', token);
    expect(usage.status).toBe(200);
    const usageBody = (await usage.json()) as any;
    expect(usageBody.events).toHaveLength(1);
    expect(usageBody.events[0].quantity).toBe(40);

    let memberDenied = false;
    try {
      core.quotaService.getQuota(tenantId, 'member');
    } catch (error) {
      memberDenied = (error as { status?: number }).status === 403;
    }
    expect(memberDenied).toBe(true);

    let adminManageDenied = false;
    try {
      core.quotaService.setQuotaLimit(tenantId, userId, 'admin', 200);
    } catch (error) {
      adminManageDenied = (error as { status?: number }).status === 403;
    }
    expect(adminManageDenied).toBe(true);

    advance(30 * 24 * 60 * 60 * 1000 + 1);
    const reset = core.quotaService.getQuota(tenantId, 'owner');
    expect(reset.usedTokens).toBe(0);
    expect(reset.remainingTokens).toBe(100);
  });
});
