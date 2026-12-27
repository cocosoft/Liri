/**
 * B3-1：邮件发送信封映射测试（cc 透传 / HTML 正文 / 收件人归一化）
 */
import { describe, expect, it } from 'bun:test';
import {
  buildSmtpEnvelope,
  EmailSender,
  resetEmailSendRateLimitForTests,
  selectEmailAccount,
} from '@openliri/office/email/EmailSender';
import type { EmailConfigService } from '@openliri/office/email/EmailConfigService';
import type { EmailAccount } from '@openliri/office/mail/types';
import { MailError } from '@openliri/office/mail/MailError';
import { buildMailSendArgs } from '@openliri/office/mail/tools/MailSendTool';

describe('B3-1 邮件发送参数透传', () => {
  it('buildSmtpEnvelope：to/cc 归一化并透传，htmlBody 映射为 html', () => {
    const env = buildSmtpEnvelope({
      to: [' a@example.com ', '', 'b@example.com'],
      cc: [' c@example.com ', ''],
      subject: 'Hi',
      body: 'plain',
      htmlBody: '<p>Hi</p>',
    });
    expect(env).toEqual({
      to: 'a@example.com, b@example.com',
      cc: 'c@example.com',
      subject: 'Hi',
      text: 'plain',
      html: '<p>Hi</p>',
    });
  });

  it('buildSmtpEnvelope：未提供 cc/htmlBody 时省略对应字段', () => {
    const env = buildSmtpEnvelope({
      to: 'a@example.com',
      subject: 'Hi',
      body: 'plain',
    });
    expect(env).toEqual({
      to: 'a@example.com',
      subject: 'Hi',
      text: 'plain',
    });
    expect('cc' in env).toBe(false);
    expect('html' in env).toBe(false);
  });

  it('B4 selectEmailAccount：缺省第一个账户；按 id/user 精确匹配；未知/空配置 fail-fast', () => {
    const accounts = [
      {
        id: 'acc-1',
        provider: 'custom',
        authMethod: 'password',
        user: 'one@example.com',
      },
      {
        id: 'acc-2',
        provider: 'gmail',
        authMethod: 'oauth2',
        user: 'two@example.com',
      },
    ] as EmailAccount[];

    expect(selectEmailAccount(accounts).id).toBe('acc-1');
    expect(selectEmailAccount(accounts, 'acc-2').id).toBe('acc-2');
    expect(selectEmailAccount(accounts, 'two@example.com').id).toBe('acc-2');
    expect(() => selectEmailAccount(accounts, 'acc-x')).toThrow(
      /未找到指定邮箱账户/
    );
    expect(() => selectEmailAccount([], undefined)).toThrow(/未配置邮箱账户/);
  });

  it('selectEmailAccount 抛 MailError 且带稳定错误码（CS02）', () => {
    const capture = (fn: () => unknown): unknown => {
      try {
        fn();
        return null;
      } catch (err) {
        return err;
      }
    };
    const notConfigured = capture(() => selectEmailAccount([], undefined));
    expect(notConfigured).toBeInstanceOf(MailError);
    expect((notConfigured as MailError).code).toBe('NOT_CONFIGURED');
    expect((notConfigured as Error).message).toContain('未配置邮箱账户');

    const accounts = [
      {
        id: 'acc-1',
        provider: 'custom',
        authMethod: 'password',
        user: 'one@example.com',
      },
    ] as EmailAccount[];
    const missing = capture(() => selectEmailAccount(accounts, 'acc-x'));
    expect(missing).toBeInstanceOf(MailError);
    expect((missing as MailError).code).toBe('SEND_FAILED');
  });

  it('前置校验失败释放限流配额：10 次失败后第 11 次仍返回真实校验错误', async () => {
    resetEmailSendRateLimitForTests();
    try {
      const configService = {
        getAccounts: () => [],
      } as unknown as EmailConfigService;
      const sender = new EmailSender(configService);
      for (let i = 0; i < 10; i++) {
        await expect(
          sender.send({ to: 'a@example.com', subject: 's', body: 'b' })
        ).rejects.toThrow(/未配置邮箱账户/);
      }
      // 若失败路径未释放占位配额，此处会变成「每分钟最多发送 10 封邮件」
      await expect(
        sender.send({ to: 'a@example.com', subject: 's', body: 'b' })
      ).rejects.toThrow(/未配置邮箱账户/);
    } finally {
      resetEmailSendRateLimitForTests();
    }
  });

  it('buildMailSendArgs：解析 cc/attachments 逗号列表并透传 htmlBody', () => {
    const args = buildMailSendArgs({
      to: 'a@example.com, b@example.com',
      subject: 'S',
      body: 'B',
      cc: 'c@example.com, d@example.com',
      attachments: '/tmp/one.pdf, /tmp/two.txt',
      htmlBody: '<b>B</b>',
    });
    expect(args).toEqual({
      to: ['a@example.com', 'b@example.com'],
      subject: 'S',
      body: 'B',
      cc: ['c@example.com', 'd@example.com'],
      htmlBody: '<b>B</b>',
      attachments: [{ path: '/tmp/one.pdf' }, { path: '/tmp/two.txt' }],
    });
  });

  it('B4 buildMailSendArgs：accountId 透传（空值省略）', () => {
    expect(
      buildMailSendArgs({
        to: 'a@example.com',
        subject: 'S',
        body: 'B',
        accountId: ' acc-2 ',
      }).accountId
    ).toBe('acc-2');
    expect(
      buildMailSendArgs({
        to: 'a@example.com',
        subject: 'S',
        body: 'B',
        accountId: '   ',
      })
    ).not.toHaveProperty('accountId');
  });
});
