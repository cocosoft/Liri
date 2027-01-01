import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { createHttpApp } from '../src/httpApp';

describe('browser auth entry pages', () => {
  it('renders register and forgot-password pages and links from login', async () => {
    const core = new CloudAuth({
      dbPath: ':memory:',
      config: { issuer: 'https://auth.test' },
    });
    const app = createHttpApp(core);
    const register = await app.handle(
      new Request('https://auth.test/register')
    );
    expect(register.status).toBe(200);
    const registerHtml = await register.text();
    expect(registerHtml).toContain('id="register-form"');
    expect(registerHtml).toContain('/v1/auth/register');
    expect(registerHtml).toContain('id="register-password"');

    const forgot = await app.handle(
      new Request('https://auth.test/forgot-password')
    );
    expect(forgot.status).toBe(200);
    const forgotHtml = await forgot.text();
    expect(forgotHtml).toContain('id="forgot-form"');
    expect(forgotHtml).toContain('/v1/auth/password/reset/request');

    const login = await app.handle(
      new Request('https://auth.test/login?return_to=%2Faccount')
    );
    const loginHtml = await login.text();
    expect(loginHtml).toContain(
      '/register?return_to=%2Faccount'
    );
    expect(loginHtml).toContain('/forgot-password');
  });
});
