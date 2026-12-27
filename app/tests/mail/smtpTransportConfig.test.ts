/**
 * SMTP 传输配置：465 端口启用隐式 TLS（secure:true），587/缺省走 STARTTLS。
 */
import { describe, expect, it } from 'bun:test';
import { buildSmtpTransportConfig } from '@openliri/office/email/EmailSender';
import type { EmailAccount } from '@openliri/office/mail/types';

const BASE: EmailAccount = {
  id: 'acc-1',
  provider: 'custom',
  authMethod: 'password',
  user: 'u@example.com',
  pass: 'secret',
  smtpHost: 'smtp.example.com',
  smtpPort: 465,
};

describe('SMTP 传输配置', () => {
  it('smtpPort=465 ⇒ secure:true，直接 TLS 连接', () => {
    const config = buildSmtpTransportConfig(BASE);
    expect(config.port).toBe(465);
    expect(config.secure).toBe(true);
    expect(config.authMethod).toBe('login');
    expect(config.pass).toBe('secret');
  });

  it('smtpPort=587 或缺省 ⇒ secure:false，走 STARTTLS', () => {
    const explicit = buildSmtpTransportConfig({ ...BASE, smtpPort: 587 });
    expect(explicit.port).toBe(587);
    expect(explicit.secure).toBe(false);

    const fallback = buildSmtpTransportConfig({
      ...BASE,
      smtpPort: undefined,
    });
    expect(fallback.port).toBe(587);
    expect(fallback.secure).toBe(false);
  });
});
