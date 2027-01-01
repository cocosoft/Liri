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

function request(
  app: ReturnType<typeof createHttpApp>,
  method: string,
  path: string,
  token: string,
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<Response> {
  return app.handle(
    new Request(`https://auth.test${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
  );
}

describe('billing invoices', () => {
  it('issues invoices from usage, lists them, marks paid and enforces roles', async () => {
    const { core, app, advance } = setup();
    const alice = await register(app, 'alice@example.test');
    const token = await accessToken(app, alice.cookie);
    const tenantId = alice.body.tenant.id as string;
    const start = 1_800_000_000_000;
    core.quotaService.recordUsage({
      tenantId,
      userId: alice.body.user.id,
      quantity: 40,
      metric: 'tokens',
    });
    advance(1000);
    core.quotaService.recordUsage({
      tenantId,
      userId: alice.body.user.id,
      quantity: 60,
      metric: 'tokens',
    });

    const issued = await request(
      app,
      'POST',
      '/v1/billing/invoices',
      token,
      { period_start: start, period_end: start + 1000 },
      { 'idempotency-key': 'invoice-issue-1' }
    );
    expect(issued.status).toBe(201);
    const invoice = ((await issued.json()) as any).invoice;
    expect(invoice.totalQuantity).toBe(100);
    expect(invoice.totalCostMicros).toBe(100);
    expect(invoice.status).toBe('issued');
    const replay = await request(
      app,
      'POST',
      '/v1/billing/invoices',
      token,
      { period_start: start, period_end: start + 1000 },
      { 'idempotency-key': 'invoice-issue-1' }
    );
    expect(replay.status).toBe(201);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(((await replay.json()) as any).invoice.id).toBe(invoice.id);

    const list = await request(app, 'GET', '/v1/billing/invoices', token);
    expect(list.status).toBe(200);
    expect(((await list.json()) as any).invoices).toHaveLength(1);

    const paid = await request(
      app,
      'POST',
      `/v1/billing/invoices/${invoice.id}/mark-paid`,
      token
    );
    expect(paid.status).toBe(200);
    const paidInvoice = ((await paid.json()) as any).invoice;
    expect(paidInvoice.status).toBe('paid');
    expect(paidInvoice.paidAt).not.toBeNull();
    const paidAgain = await request(
      app,
      'POST',
      `/v1/billing/invoices/${invoice.id}/mark-paid`,
      token
    );
    expect(paidAgain.status).toBe(200);
    expect(((await paidAgain.json()) as any).invoice.status).toBe('paid');

    const partialRefund = await request(
      app,
      'POST',
      `/v1/billing/invoices/${invoice.id}/refunds`,
      token,
      { amount_micros: 40, reason: 'partial' }
    );
    expect(partialRefund.status).toBe(201);
    const partialBody = (await partialRefund.json()) as any;
    expect(partialBody.refundedMicros).toBe(40);
    expect(partialBody.remainingRefundableMicros).toBe(60);
    const tooMuch = await request(
      app,
      'POST',
      `/v1/billing/invoices/${invoice.id}/refunds`,
      token,
      { amount_micros: 70 }
    );
    expect(tooMuch.status).toBe(400);
    expect(((await tooMuch.json()) as any).error.code).toBe(
      'REFUND_EXCEEDS_INVOICE'
    );
    const remainingRefund = await request(
      app,
      'POST',
      `/v1/billing/invoices/${invoice.id}/refunds`,
      token,
      { amount_micros: 60 }
    );
    expect(remainingRefund.status).toBe(201);
    expect(((await remainingRefund.json()) as any).remainingRefundableMicros).toBe(
      0
    );
    const refunds = await request(
      app,
      'GET',
      `/v1/billing/invoices/${invoice.id}/refunds`,
      token
    );
    expect(refunds.status).toBe(200);
    expect(((await refunds.json()) as any).refunds).toHaveLength(2);

    const secondIssued = await request(
      app,
      'POST',
      '/v1/billing/invoices',
      token,
      { period_start: start, period_end: start + 1000 }
    );
    const secondInvoice = ((await secondIssued.json()) as any).invoice;
    const voided = await request(
      app,
      'POST',
      `/v1/billing/invoices/${secondInvoice.id}/void`,
      token
    );
    expect(voided.status).toBe(200);
    expect(((await voided.json()) as any).invoice.status).toBe('void');
    const voidedAgain = await request(
      app,
      'POST',
      `/v1/billing/invoices/${secondInvoice.id}/void`,
      token
    );
    expect(voidedAgain.status).toBe(200);
    const payVoided = await request(
      app,
      'POST',
      `/v1/billing/invoices/${secondInvoice.id}/mark-paid`,
      token
    );
    expect(payVoided.status).toBe(409);
    const paidVoid = await request(
      app,
      'POST',
      `/v1/billing/invoices/${invoice.id}/void`,
      token
    );
    expect(paidVoid.status).toBe(409);

    const invalidPeriod = await request(
      app,
      'POST',
      '/v1/billing/invoices',
      token,
      { period_start: start + 1000, period_end: start }
    );
    expect(invalidPeriod.status).toBe(400);

    let adminIssueDenied = false;
    try {
      core.billingService.issueInvoice(
        tenantId,
        alice.body.user.id,
        'admin',
        { periodStart: start, periodEnd: start + 1000 }
      );
    } catch (error) {
      adminIssueDenied = (error as { status?: number }).status === 403;
    }
    expect(adminIssueDenied).toBe(true);
    let adminRefundDenied = false;
    try {
      core.billingService.refundInvoice(
        tenantId,
        invoice.id,
        alice.body.user.id,
        'admin',
        { amountMicros: 1 }
      );
    } catch (error) {
      adminRefundDenied = (error as { status?: number }).status === 403;
    }
    expect(adminRefundDenied).toBe(true);
    expect(
      core.billingService.listInvoices(tenantId, 'admin', 10)
    ).toHaveLength(2);

    const bob = await register(app, 'bob@example.test');
    const bobToken = await accessToken(app, bob.cookie);
    const bobList = await request(app, 'GET', '/v1/billing/invoices', bobToken);
    expect(((await bobList.json()) as any).invoices).toHaveLength(0);
    const crossPay = await request(
      app,
      'POST',
      `/v1/billing/invoices/${invoice.id}/mark-paid`,
      bobToken
    );
    expect(crossPay.status).toBe(404);
    const crossRefund = await request(
      app,
      'POST',
      `/v1/billing/invoices/${invoice.id}/refunds`,
      bobToken,
      { amount_micros: 1 }
    );
    expect(crossRefund.status).toBe(404);
  });
});
