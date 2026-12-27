/**
 * IMAP 客户端配置共享构造：143 端口 STARTTLS 规则、默认端口/主机推导、密码覆盖
 */
import { describe, expect, it } from 'bun:test';
import { buildImapClientConfig } from '@openliri/office/email/imapConfig';

describe('buildImapClientConfig', () => {
  it('143 端口走 STARTTLS（secure:false）', () => {
    const config = buildImapClientConfig({
      imapHost: 'imap.example.com',
      imapPort: 143,
      user: 'u@example.com',
      pass: 'secret',
    });
    expect(config).toEqual({
      host: 'imap.example.com',
      port: 143,
      secure: false,
      auth: { user: 'u@example.com', pass: 'secret' },
    });
  });

  it('993 与缺省端口默认 SSL（secure:true）', () => {
    const explicit = buildImapClientConfig({
      imapHost: 'imap.example.com',
      imapPort: 993,
      user: 'u',
      pass: 'p',
    });
    expect(explicit.port).toBe(993);
    expect(explicit.secure).toBe(true);

    const fallback = buildImapClientConfig({
      imapHost: 'imap.example.com',
      user: 'u',
      pass: 'p',
    });
    expect(fallback.port).toBe(993);
    expect(fallback.secure).toBe(true);
  });

  it('imapHost 缺省由 smtpHost 推导；传入 pass 参数覆盖账户 pass', () => {
    const config = buildImapClientConfig(
      {
        smtpHost: 'smtp.example.com',
        user: 'u',
        pass: 'cipher',
      },
      'plain'
    );
    expect(config.host).toBe('imap.example.com');
    expect(config.auth.pass).toBe('plain');
  });
});
