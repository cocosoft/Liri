import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { pkceChallengeS256 } from '../src/crypto';
import { createHttpApp } from '../src/httpApp';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function setup(options: {
  upstreamUrl?: string | null;
  failUpstream?: boolean;
  quotaLimit?: number;
}) {
  let now = 1_800_000_000_000;
  const upstreamCalls: Array<{
    url: string;
    headers: Record<string, string>;
    body: unknown;
  }> = [];
  const upstreamFetch = (async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    upstreamCalls.push({
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: JSON.parse(String(init?.body ?? '{}')),
    });
    if (options.failUpstream) {
      return jsonResponse({ error: 'upstream down' }, 500);
    }
    return jsonResponse({
      id: 'cmpl-1',
      choices: [],
      usage: { prompt_tokens: 20, completion_tokens: 30, total_tokens: 50 },
    });
  }) as typeof fetch;
  const core = new CloudAuth({
    dbPath: ':memory:',
    now: () => now,
    config: {
      issuer: 'https://auth.test',
      defaultMonthlyTokenLimit: options.quotaLimit ?? 1000,
      ...(options.upstreamUrl !== undefined
        ? { modelUpstreamUrl: options.upstreamUrl }
        : {}),
      modelUpstreamApiKey: 'provider-secret',
    },
    modelProxyFetch: upstreamFetch,
  });
  return { core, app: createHttpApp(core), upstreamCalls };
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

function callProxy(
  app: ReturnType<typeof createHttpApp>,
  token: string,
  body: Record<string, unknown>
): Promise<Response> {
  return app.handle(
    new Request('https://auth.test/v1/model-proxy/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    })
  );
}

describe('model proxy', () => {
  it('forwards with server credentials and records upstream token usage', async () => {
    const { core, app, upstreamCalls } = setup({
      upstreamUrl: 'https://upstream.test/v1/chat/completions',
    });
    const alice = await register(app, 'alice@example.test');
    const token = await accessToken(app, alice.cookie);
    const response = await callProxy(app, token, {
      model: 'provider-model',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(response.status).toBe(200);
    expect(((await response.json()) as any).id).toBe('cmpl-1');
    expect(upstreamCalls).toHaveLength(1);
    expect(upstreamCalls[0]?.headers.authorization).toBe(
      'Bearer provider-secret'
    );
    expect((upstreamCalls[0]?.body as any).messages[0].content).toBe('hi');
    const quota = core.quotaService.getQuota(
      alice.body.tenant.id,
      'owner'
    );
    expect(quota.usedTokens).toBe(50);
    expect(quota.remainingTokens).toBe(950);

    let viewerBlocked = false;
    try {
      await core.modelProxyService.chatCompletion({
        tenantId: alice.body.tenant.id,
        userId: alice.body.user.id,
        role: 'viewer',
        body: { model: 'provider-model', messages: [] },
      });
    } catch (error) {
      viewerBlocked = (error as { status?: number }).status === 403;
    }
    expect(viewerBlocked).toBe(true);
  });

  it('records consumed usage even over quota, then blocks the next call', async () => {
    const { core, app, upstreamCalls } = setup({
      upstreamUrl: 'https://upstream.test/v1/chat/completions',
      quotaLimit: 30,
    });
    const alice = await register(app, 'alice@example.test');
    const token = await accessToken(app, alice.cookie);
    const first = await callProxy(app, token, { messages: [] });
    expect(first.status).toBe(200);
    expect(upstreamCalls).toHaveLength(1);
    const quota = core.quotaService.getQuota(alice.body.tenant.id, 'owner');
    expect(quota.usedTokens).toBe(50);
    expect(quota.remainingTokens).toBe(0);

    const second = await callProxy(app, token, { messages: [] });
    expect(second.status).toBe(429);
    expect(((await second.json()) as any).error.code).toBe('QUOTA_EXCEEDED');
    expect(upstreamCalls).toHaveLength(1);
  });

  it('maps upstream errors to 502 and requires configuration', async () => {
    const failing = setup({
      upstreamUrl: 'https://upstream.test/v1/chat/completions',
      failUpstream: true,
    });
    const alice = await register(failing.app, 'alice@example.test');
    const token = await accessToken(failing.app, alice.cookie);
    const failed = await callProxy(failing.app, token, {
      messages: [],
    });
    expect(failed.status).toBe(502);
    expect(((await failed.json()) as any).error.code).toBe(
      'MODEL_UPSTREAM_ERROR'
    );

    const unconfigured = setup({ upstreamUrl: null });
    const bob = await register(unconfigured.app, 'bob@example.test');
    const bobToken = await accessToken(unconfigured.app, bob.cookie);
    const missing = await callProxy(unconfigured.app, bobToken, {
      messages: [],
    });
    expect(missing.status).toBe(503);
    expect(((await missing.json()) as any).error.code).toBe(
      'MODEL_PROXY_NOT_CONFIGURED'
    );
  });
});
