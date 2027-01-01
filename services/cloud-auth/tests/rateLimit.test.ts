import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { createHttpApp } from '../src/httpApp';

function jsonRequest(
  app: ReturnType<typeof createHttpApp>,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<Response> {
  return app.handle(
    new Request(`https://auth.test${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  );
}

describe('HTTP rate limiting', () => {
  it('returns 429 with Retry-After for repeated login attempts and resets after the window', async () => {
    let now = 1_800_000_000_000;
    const core = new CloudAuth({
      dbPath: ':memory:',
      now: () => now,
      config: {
        issuer: 'https://auth.test',
        rateLimits: { loginMax: 2, windowSeconds: 60 },
      },
    });
    const app = createHttpApp(core);
    const registered = await jsonRequest(app, 'POST', '/v1/auth/register', {
      email: 'alice@example.test',
      password: 'correct-password',
      name: 'Alice',
    });
    expect(registered.status).toBe(201);

    const first = await jsonRequest(app, 'POST', '/v1/auth/login', {
      email: 'alice@example.test',
      password: 'wrong-password',
    });
    expect(first.status).toBe(401);
    const second = await jsonRequest(app, 'POST', '/v1/auth/login', {
      email: 'alice@example.test',
      password: 'wrong-password',
    });
    expect(second.status).toBe(401);

    const limited = await jsonRequest(app, 'POST', '/v1/auth/login', {
      email: 'alice@example.test',
      password: 'wrong-password',
    });
    expect(limited.status).toBe(429);
    const retryAfter = limited.headers.get('retry-after');
    expect(retryAfter).toBeDefined();
    expect(Number(retryAfter)).toBeGreaterThan(0);
    const limitedBody = (await limited.json()) as any;
    expect(limitedBody.error.code).toBe('RATE_LIMITED');
    expect(typeof limitedBody.error.requestId).toBe('string');

    now += 60_100;
    const afterWindow = await jsonRequest(app, 'POST', '/v1/auth/login', {
      email: 'alice@example.test',
      password: 'wrong-password',
    });
    expect(afterWindow.status).toBe(401);
  });

  it('rate-limits device approval and token endpoint buckets', async () => {
    const core = new CloudAuth({
      dbPath: ':memory:',
      config: {
        issuer: 'https://auth.test',
        rateLimits: {
          deviceApproveMax: 1,
          tokenMax: 1,
          windowSeconds: 60,
        },
      },
    });
    const app = createHttpApp(core);
    const registered = await jsonRequest(app, 'POST', '/v1/auth/register', {
      email: 'alice@example.test',
      password: 'correct-password',
      name: 'Alice',
    });
    expect(registered.status).toBe(201);
    const registeredBody = (await registered.json()) as any;
    const cookie = (registered.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const started = await app.handle(
      new Request('https://auth.test/oauth/device_authorization', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: 'liri-cli',
          scope: 'openid cloud.api',
        }).toString(),
      })
    );
    const startedBody = (await started.json()) as any;
    const approve = () =>
      app.handle(
        new Request('https://auth.test/v1/device/approve', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie,
            'x-csrf-token': registeredBody.csrfToken,
          },
          body: JSON.stringify({ user_code: startedBody.user_code }),
        })
      );
    expect((await approve()).status).toBe(200);
    const approveLimited = await approve();
    expect(approveLimited.status).toBe(429);
    expect(approveLimited.headers.get('retry-after')).toBeDefined();

    const tokenRequest = () =>
      app.handle(
        new Request('https://auth.test/oauth/token', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: 'invalid',
            client_id: 'liri-desktop',
          }).toString(),
        })
      );
    expect((await tokenRequest()).status).toBe(400);
    const tokenLimited = await tokenRequest();
    expect(tokenLimited.status).toBe(429);
    expect(((await tokenLimited.json()) as any).error).toBe(
      'temporarily_unavailable'
    );
  });

  it('rate-limits registration by client IP and honors trusted proxy only when configured', async () => {
    let now = 1_800_000_000_000;
    const untrusted = new CloudAuth({
      dbPath: ':memory:',
      now: () => now,
      config: {
        issuer: 'https://auth.test',
        rateLimits: { registerMax: 1, windowSeconds: 60 },
      },
    });
    const untrustedApp = createHttpApp(untrusted);
    const first = await untrustedApp.handle(
      new Request('https://auth.test/v1/auth/register', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '203.0.113.10',
        },
        body: JSON.stringify({
          email: 'one@example.test',
          password: 'correct-password',
          name: 'One',
        }),
      })
    );
    expect(first.status).toBe(201);
    const second = await untrustedApp.handle(
      new Request('https://auth.test/v1/auth/register', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '203.0.113.11',
        },
        body: JSON.stringify({
          email: 'two@example.test',
          password: 'correct-password',
          name: 'Two',
        }),
      })
    );
    expect(second.status).toBe(429);

    const trusted = new CloudAuth({
      dbPath: ':memory:',
      now: () => now,
      config: {
        issuer: 'https://auth.test',
        trustProxy: true,
        rateLimits: { registerMax: 1, windowSeconds: 60 },
      },
    });
    const trustedApp = createHttpApp(trusted);
    const firstTrusted = await trustedApp.handle(
      new Request('https://auth.test/v1/auth/register', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '203.0.113.10',
        },
        body: JSON.stringify({
          email: 'three@example.test',
          password: 'correct-password',
          name: 'Three',
        }),
      })
    );
    expect(firstTrusted.status).toBe(201);
    const secondTrusted = await trustedApp.handle(
      new Request('https://auth.test/v1/auth/register', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '203.0.113.11',
        },
        body: JSON.stringify({
          email: 'four@example.test',
          password: 'correct-password',
          name: 'Four',
        }),
      })
    );
    expect(secondTrusted.status).toBe(201);
  });
});
