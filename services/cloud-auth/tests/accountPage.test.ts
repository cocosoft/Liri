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

describe('browser account page', () => {
  it('redirects unauthenticated users and renders account management glue for web sessions', async () => {
    const { app } = setup();
    const anonymous = await app.handle(
      new Request('https://auth.test/account')
    );
    expect(anonymous.status).toBe(302);
    expect(anonymous.headers.get('location')).toBe(
      '/login?return_to=%2Faccount'
    );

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
    const cookie = cookieFrom(register);
    const page = await app.handle(
      new Request('https://auth.test/account', {
        headers: { cookie },
      })
    );
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('id="account-app"');
    expect(html).toContain('id="csrf-token"');
    expect(html).toContain('/v1/me');
    expect(html).toContain('/v1/auth/sessions');
    expect(html).toContain('/v1/auth/password/change');
    expect(html).toContain('/v1/auth/logout');
    expect(html).toContain('id="passkeys-list"');
    expect(html).toContain('id="add-passkey"');
    expect(html).toContain('/v1/auth/passkeys/registration/options');
    expect(html).toContain('/v1/auth/passkeys/registration/verify');
    expect(page.headers.get('set-cookie') ?? '').toContain('liri_login_csrf=');
  });
});
