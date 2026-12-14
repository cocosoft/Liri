/**
 * B3-1：邮件发送信封映射测试（cc 透传 / HTML 正文 / 收件人归一化）
 */
import { describe, expect, it } from 'bun:test';
import { buildSmtpEnvelope } from '@openliri/office/email/EmailSender';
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
});
