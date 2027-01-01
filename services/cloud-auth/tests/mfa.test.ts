import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { createHttpApp } from '../src/httpApp';
import { decryptSecret, encryptSecret } from '../src/secretBox';
import {
  generateTotp,
  generateTotpSecret,
  verifyTotp,
} from '../src/totp';

function setup(config: Record<string, unknown> = {}) {
  let now = 1_800_000_000_000;
  const core = new CloudAuth({
    dbPath: ':memory:',
    now: () => now,
    config: { issuer: 'https://auth.test', ...config },
  });
  const app = createHttpApp(core);
  return {
    core,
    app,
    getNow: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function cookieFrom(response: Response): string {
  return (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

function json(
  app: ReturnType<typeof setup>['app'],
  path: string,
  body: unknown,
  headers: Record<string, string> = {}
): Promise<Response> {
  return app.handle(
    new Request(`https://auth.test${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
  );
}

async function register(
  app: ReturnType<typeof setup>['app'],
  email: string
): Promise<{ cookie: string; body: any; csrf: string }> {
  const response = await json(app, '/v1/auth/register', {
    email,
    password: 'correct-password',
    name: 'Alice',
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as any;
  return { cookie: cookieFrom(response), body, csrf: body.csrfToken };
}

describe('TOTP and secret storage primitives', () => {
  it('matches RFC 6238 SHA-1 vector and supports verification window', () => {
    const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    expect(generateTotp(secret, 59_000, 30, 8)).toBe('94287082');
    const generated = generateTotp(secret, 1_800_000_000_000, 30, 6);
    expect(verifyTotp(generated, secret, 1_800_000_000_000)).toBe(true);
    expect(verifyTotp(generated, secret, 1_800_000_000_000 + 30_000)).toBe(
      true
    );
    expect(verifyTotp('000000', secret, 1_800_000_000_000)).toBe(false);
  });

  it('encrypts and authenticates TOTP secrets', () => {
    const key = Buffer.alloc(32, 7);
    const encrypted = encryptSecret('plain-secret', key);
    expect(encrypted).not.toContain('plain-secret');
    expect(decryptSecret(encrypted, key)).toBe('plain-secret');
    const tampered = encrypted.replace(/.$/, (char) =>
      char === 'A' ? 'B' : 'A'
    );
    expect(() => decryptSecret(tampered, key)).toThrow();
  });
});

describe('TOTP MFA flows', () => {
  it('enrolls, confirms, challenges login, supports recovery codes and disables', async () => {
    const { app, getNow, advance } = setup();
    const alice = await register(app, 'alice@example.test');

    const enroll = await json(
      app,
      '/v1/auth/mfa/totp/enroll',
      {},
      { cookie: alice.cookie, 'x-csrf-token': alice.csrf }
    );
    expect(enroll.status).toBe(200);
    const enrollBody = (await enroll.json()) as any;
    expect(enrollBody.otpauthUri.startsWith('otpauth://totp/')).toBe(true);
    const secret = enrollBody.secret as string;

    const confirm = await json(
      app,
      '/v1/auth/mfa/totp/confirm',
      { code: generateTotp(secret, getNow()) },
      { cookie: alice.cookie, 'x-csrf-token': alice.csrf }
    );
    expect(confirm.status).toBe(200);
    const recoveryCodes = ((await confirm.json()) as any).recoveryCodes as string[];
    expect(recoveryCodes).toHaveLength(8);
    expect(new Set(recoveryCodes).size).toBe(8);

    const status = await app.handle(
      new Request('https://auth.test/v1/auth/mfa/status', {
        headers: { cookie: alice.cookie },
      })
    );
    expect(((await status.json()) as any).enabled).toBe(true);

    const login = await json(app, '/v1/auth/login', {
      email: 'alice@example.test',
      password: 'correct-password',
    });
    expect(login.status).toBe(200);
    expect(login.headers.get('set-cookie')).toBeNull();
    const loginBody = (await login.json()) as any;
    expect(loginBody.mfaRequired).toBe(true);
    expect(loginBody.challengeToken).toBeDefined();

    const wrong = await json(app, '/v1/auth/mfa/login', {
      challenge_token: loginBody.challengeToken,
      code: '000000',
    });
    expect(wrong.status).toBe(400);
    expect(((await wrong.json()) as any).error.code).toBe('INVALID_MFA_CODE');

    const replayed = await json(app, '/v1/auth/mfa/login', {
      challenge_token: loginBody.challengeToken,
      code: generateTotp(secret, getNow()),
    });
    expect(replayed.status).toBe(400);
    expect(((await replayed.json()) as any).error.code).toBe('INVALID_MFA_CODE');
    advance(30_000);

    const verified = await json(app, '/v1/auth/mfa/login', {
      challenge_token: loginBody.challengeToken,
      code: generateTotp(secret, getNow()),
    });
    expect(verified.status).toBe(200);
    const verifiedBody = (await verified.json()) as any;
    expect(verifiedBody.user.email).toBe('alice@example.test');
    const mfaCookie = cookieFrom(verified);
    expect(mfaCookie.startsWith('liri_web_session=')).toBe(true);
    const mfaCsrf = verifiedBody.csrfToken;

    const loginForRecovery = await json(app, '/v1/auth/login', {
      email: 'alice@example.test',
      password: 'correct-password',
    });
    const recoveryChallenge = ((await loginForRecovery.json()) as any)
      .challengeToken;
    const recoveryLogin = await json(app, '/v1/auth/mfa/login', {
      challenge_token: recoveryChallenge,
      code: recoveryCodes[0],
    });
    expect(recoveryLogin.status).toBe(200);

    const loginForReuse = await json(app, '/v1/auth/login', {
      email: 'alice@example.test',
      password: 'correct-password',
    });
    const reuseChallenge = ((await loginForReuse.json()) as any).challengeToken;
    const reused = await json(app, '/v1/auth/mfa/login', {
      challenge_token: reuseChallenge,
      code: recoveryCodes[0],
    });
    expect(reused.status).toBe(400);

    advance(30_000);
    const disable = await json(
      app,
      '/v1/auth/mfa/totp/disable',
      {
        password: 'correct-password',
        code: generateTotp(secret, getNow()),
      },
      { cookie: mfaCookie, 'x-csrf-token': mfaCsrf }
    );
    expect(disable.status).toBe(200);
    expect(((await disable.json()) as any).enabled).toBe(false);

    const loginAfter = await json(app, '/v1/auth/login', {
      email: 'alice@example.test',
      password: 'correct-password',
    });
    expect(loginAfter.status).toBe(200);
    const afterBody = (await loginAfter.json()) as any;
    expect(afterBody.mfaRequired).toBe(false);
    expect(afterBody.user.email).toBe('alice@example.test');
  });

  it('supports the browser /login MFA challenge form', async () => {
    const { app, getNow, advance } = setup();
    const alice = await register(app, 'alice@example.test');
    const enroll = await json(
      app,
      '/v1/auth/mfa/totp/enroll',
      {},
      { cookie: alice.cookie, 'x-csrf-token': alice.csrf }
    );
    const secret = ((await enroll.json()) as any).secret as string;
    await json(
      app,
      '/v1/auth/mfa/totp/confirm',
      { code: generateTotp(secret, getNow()) },
      { cookie: alice.cookie, 'x-csrf-token': alice.csrf }
    );
    advance(30_000);

    const loginPage = await app.handle(
      new Request(
        `https://auth.test/login?return_to=${encodeURIComponent('/device')}`
      )
    );
    const loginHtml = await loginPage.text();
    const loginCsrf = /name="csrf_token" value="([^"]+)"/.exec(loginHtml)?.[1] ?? '';
    const loginCsrfCookie = cookieFrom(loginPage);
    const loginPost = await app.handle(
      new Request('https://auth.test/login', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          cookie: loginCsrfCookie,
        },
        body: new URLSearchParams({
          email: 'alice@example.test',
          password: 'correct-password',
          csrf_token: loginCsrf,
          return_to: '/device',
        }).toString(),
      })
    );
    expect(loginPost.status).toBe(200);
    const mfaHtml = await loginPost.text();
    const mfaCsrf = /name="csrf_token" value="([^"]+)"/.exec(mfaHtml)?.[1] ?? '';
    const challenge =
      /name="challenge_token" value="([^"]+)"/.exec(mfaHtml)?.[1] ?? '';
    expect(challenge.length).toBeGreaterThan(20);
    const mfaCsrfCookie = cookieFrom(loginPost);

    const mfaPost = await app.handle(
      new Request('https://auth.test/login/mfa', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          cookie: mfaCsrfCookie,
        },
        body: new URLSearchParams({
          challenge_token: challenge,
          code: generateTotp(secret, getNow()),
          csrf_token: mfaCsrf,
          return_to: '/device',
        }).toString(),
      })
    );
    expect(mfaPost.status).toBe(303);
    expect(mfaPost.headers.get('location')).toBe('/device');
    expect(mfaPost.headers.get('set-cookie')).toContain('liri_web_session=');
  });
});
