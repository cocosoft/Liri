import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import { createHttpApp } from '../src/httpApp';

describe('email link pages', () => {
  it('serves verify-email and reset-password pages using hash tokens', async () => {
    const core = new CloudAuth({
      dbPath: ':memory:',
      config: { issuer: 'https://auth.test' },
    });
    const app = createHttpApp(core);
    const verify = await app.handle(
      new Request('https://auth.test/verify-email')
    );
    expect(verify.status).toBe(200);
    const verifyHtml = await verify.text();
    expect(verifyHtml).toContain('id="verify-status"');
    expect(verifyHtml).toContain('/v1/auth/email/verify');
    expect(verifyHtml).toContain('window.location.hash');
    expect(verifyHtml).not.toContain('?token=');

    const reset = await app.handle(
      new Request('https://auth.test/reset-password')
    );
    expect(reset.status).toBe(200);
    const resetHtml = await reset.text();
    expect(resetHtml).toContain('id="reset-form"');
    expect(resetHtml).toContain('/v1/auth/password/reset/confirm');
    expect(resetHtml).toContain('id="new-password"');
    expect(resetHtml).toContain('window.location.hash');
  });
});
