/**
 * EmailTool.testConnection IMAP 配置：空 imapHost 时与 EmailReader 一致，
 * 由 buildImapClientConfig 从 smtpHost 推导；显式 imapHost 优先。
 */
import { describe, expect, it } from 'bun:test';
import { EmailTool } from '@openliri/office/email/EmailTool';

interface CapturedConfig {
  host: string;
  port: number;
  secure: boolean;
  auth: { user: string; pass: string };
}

class FakeImapFlow {
  static configs: CapturedConfig[] = [];
  constructor(config: unknown) {
    FakeImapFlow.configs.push(config as CapturedConfig);
  }
  async connect() {}
  async logout() {}
  close() {}
}

function makeTool(): EmailTool {
  FakeImapFlow.configs = [];
  return new EmailTool(async () => ({ ImapFlow: FakeImapFlow }));
}

describe('EmailTool.testConnection IMAP 配置', () => {
  it('imapHost 为空时从 smtpHost 推导（smith→imap）并保留 143 STARTTLS', async () => {
    const tool = makeTool();
    const res = await tool.testConnection({
      imapHost: '',
      smtpHost: 'smtp.example.com',
      imapPort: 143,
      user: 'u@example.com',
      pass: 'secret',
    });
    expect(res).toEqual({ ok: true });
    expect(FakeImapFlow.configs[0]!.host).toBe('imap.example.com');
    expect(FakeImapFlow.configs[0]!.port).toBe(143);
    expect(FakeImapFlow.configs[0]!.secure).toBe(false);
    expect(FakeImapFlow.configs[0]!.auth).toEqual({
      user: 'u@example.com',
      pass: 'secret',
    });
  });

  it('显式 imapHost 优先于 smtpHost 推导', async () => {
    const tool = makeTool();
    await tool.testConnection({
      imapHost: 'imap.custom.com',
      smtpHost: 'smtp.example.com',
      imapPort: 993,
      user: 'u@example.com',
      pass: 'secret',
    });
    expect(FakeImapFlow.configs[0]!.host).toBe('imap.custom.com');
    expect(FakeImapFlow.configs[0]!.secure).toBe(true);
  });
});
