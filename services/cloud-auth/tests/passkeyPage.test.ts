import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { createHttpApp } from '../src/httpApp';

function setup() {
  const core = new CloudAuth({
    dbPath: ':memory:',
    config: { issuer: 'https://auth.test' },
  });
  return { core, app: createHttpApp(core) };
}

function cookieFrom(response: Response): string {
  return (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

function hiddenValue(html: string, name: string): string {
  const match = new RegExp(`name="${name}" value="([^"]*)"`).exec(html);
  return match?.[1] ?? '';
}

describe('browser passkey login pages', () => {
  it('renders passkey login glue on /login and passkey MFA glue on the challenge page', async () => {
    const { core, app } = setup();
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
    const registered = (await register.json()) as any;

    const loginPage = await app.handle(
      new Request('https://auth.test/login')
    );
    expect(loginPage.status).toBe(200);
    const loginHtml = await loginPage.text();
    expect(loginHtml).toContain('id="passkey-login"');
    expect(loginHtml).toContain('navigator.credentials.get');
    expect(loginHtml).toContain('/v1/auth/passkeys/login/options');
    expect(loginHtml).toContain('/v1/auth/passkeys/login');
    expect(loginHtml).toContain("userVerification");

    core.store.insertPasskey({
      credentialId: 'cred_1',
      userId: registered.user.id,
      publicKeyJwk: '{}',
      algorithm: -7,
      signCount: 0,
      transports: null,
      name: null,
      createdAt: core.now(),
      lastUsedAt: null,
    });
    const csrfCookie = cookieFrom(loginPage);
    const csrf = hiddenValue(loginHtml, 'csrf_token');
    const mfaResponse = await app.handle(
      new Request('https://auth.test/login', {
        method: 'POST',
        headers: {
          cookie: csrfCookie,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          csrf_token: csrf,
          return_to: '/device',
          email: 'alice@example.test',
          password: 'correct-password',
        }).toString(),
      })
    );
    expect(mfaResponse.status).toBe(200);
    const mfaHtml = await mfaResponse.text();
    expect(mfaHtml).toContain('id="passkey-mfa"');
    expect(mfaHtml).toContain('/v1/auth/passkeys/authentication/options');
    expect(mfaHtml).toContain('/v1/auth/passkeys/authentication/login');
    expect(mfaHtml).toContain('/device');
  });
});
