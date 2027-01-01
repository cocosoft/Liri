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
      tokenPriceMicrosPer1K: 1000,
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

describe('usage summary', () => {
  it('aggregates tenant usage by metric and supports time ranges', async () => {
    const { core, app, advance } = setup();
    const alice = await register(app, 'alice@example.test');
    const token = await accessToken(app, alice.cookie);
    const tenantId = alice.body.tenant.id as string;
    const userId = alice.body.user.id as string;
    const start = 1_800_000_000_000;
    core.quotaService.recordUsage({
      tenantId,
      userId,
      quantity: 40,
      metric: 'tokens',
    });
    advance(1000);
    core.quotaService.recordUsage({
      tenantId,
      userId,
      quantity: 60,
      metric: 'tokens',
    });
    const response = await app.handle(
      new Request('https://auth.test/v1/usage/summary', {
        headers: { authorization: `Bearer ${token}` },
      })
    );
    expect(response.status).toBe(200);
    const summary = ((await response.json()) as any).summary;
    expect(summary.metrics).toHaveLength(1);
    expect(summary.metrics[0]).toEqual({
      metric: 'tokens',
      quantity: 100,
      costMicros: 100,
      events: 2,
    });
    expect(summary.totalQuantity).toBe(100);
    expect(summary.totalCostMicros).toBe(100);

    const ranged = await app.handle(
      new Request(
        `https://auth.test/v1/usage/summary?from=${start + 500}&to=${start + 1500}`,
        { headers: { authorization: `Bearer ${token}` } }
      )
    );
    const rangedSummary = ((await ranged.json()) as any).summary;
    expect(rangedSummary.totalQuantity).toBe(60);
    expect(rangedSummary.totalCostMicros).toBe(60);
    expect(rangedSummary.metrics[0].events).toBe(1);

    const invalid = await app.handle(
      new Request(
        `https://auth.test/v1/usage/summary?from=${start + 1000}&to=${start}`,
        { headers: { authorization: `Bearer ${token}` } }
      )
    );
    expect(invalid.status).toBe(400);

    let memberDenied = false;
    try {
      core.quotaService.summarizeUsage(tenantId, 'member');
    } catch (error) {
      memberDenied = (error as { status?: number }).status === 403;
    }
    expect(memberDenied).toBe(true);
  });
});
