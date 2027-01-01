import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { createHttpApp } from '../src/httpApp';

describe('HTML login form', () => {
  it('requires a matching CSRF cookie/token before creating a web session', async () => {
    const core = new CloudAuth({
      dbPath: ':memory:',
      config: { issuer: 'https://auth.test' },
    });
    const app = createHttpApp(core);
    const registered = await app.handle(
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
    expect(registered.status).toBe(201);

    const formResponse = await app.handle(
      new Request('https://auth.test/login?return_to=%2Foauth%2Fauthorize%3Fclient_id%3Dliri-desktop')
    );
    expect(formResponse.status).toBe(200);
    const html = await formResponse.text();
    const match = /name="csrf_token" value="([^"]+)"/.exec(html);
    expect(match?.[1]).toBeDefined();
    const setCookie = formResponse.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('liri_login_csrf=');
    const csrfCookie = setCookie.split(';')[0] ?? '';

    const missingCsrf = await app.handle(
      new Request('https://auth.test/login', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          cookie: csrfCookie,
        },
        body: new URLSearchParams({
          email: 'alice@example.test',
          password: 'correct-password',
          return_to: '/oauth/authorize?client_id=liri-desktop',
        }).toString(),
      })
    );
    expect(missingCsrf.status).toBe(403);
    expect(((await missingCsrf.json()) as any).error.code).toBe('INVALID_CSRF');

    const success = await app.handle(
      new Request('https://auth.test/login', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          cookie: csrfCookie,
        },
        body: new URLSearchParams({
          email: 'alice@example.test',
          password: 'correct-password',
          csrf_token: match?.[1] ?? '',
          return_to: '/oauth/authorize?client_id=liri-desktop',
        }).toString(),
      })
    );
    expect(success.status).toBe(303);
    expect(success.headers.get('location')).toBe(
      '/oauth/authorize?client_id=liri-desktop'
    );
    expect(success.headers.get('set-cookie')).toContain('liri_web_session=');
  });
});
