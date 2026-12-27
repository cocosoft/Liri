/**
 * SMTP 邮件发送器
 *
 * B3（2026-12-15）：发送实现统一到 `channels/email`（SmtpClient 单一事实源），
 * 本类只负责账户选择、信封映射、附件白名单与限流；不再维护第二套 nodemailer 发送路径。
 * 支持密码模式与 OAuth2（AUTH XOAUTH2）。
 */

import { readFileSync } from 'fs';
import { Logger, LogLevel } from '@openliri/infra/monitoring';
import {
  SmtpClient,
  mimeTypeForExt,
  type SmtpAttachment,
  type SmtpTransportConfig,
} from '@modules/channels/email/smtpTransport';
import { validateDeliveryAttachmentPath } from '@openliri/infra/security/attachmentPathGuard';
import type { EmailSendArgs, EmailSendResult } from '../mail/types';
import { EmailConfigService } from './EmailConfigService';
import type { EmailAccount } from '../mail/types';
import { assertKeyFingerprint, resolvePlainPassword } from './crypto';
import { MailError } from '../mail/MailError';

const logger = new Logger({
  module: 'mail:email',
  level: LogLevel.INFO,
});

/** 频率限制：每分钟最多 10 封 */
let sendCountThisMinute = 0;
let minuteWindow = Date.now();

/** 测试隔离：重置发送限流状态 */
export function resetEmailSendRateLimitForTests(): void {
  sendCountThisMinute = 0;
  minuteWindow = Date.now();
}

/** B4：多账户选择（未指定时保持旧行为用第一个账户；指定时按 id/user 精确匹配） */
export function selectEmailAccount(
  accounts: EmailAccount[],
  accountId?: string
): EmailAccount {
  if (accounts.length === 0) {
    throw new MailError(
      'NOT_CONFIGURED',
      'MAIL_AUTH_FAILED: 未配置邮箱账户，请先执行 mail:config'
    );
  }
  const requested = accountId?.trim();
  if (requested) {
    const matched = accounts.find(
      (account) => account.id === requested || account.user === requested
    );
    if (!matched) {
      throw new MailError(
        'SEND_FAILED',
        `MAIL_SEND_FAILED: 未找到指定邮箱账户: ${requested}`
      );
    }
    return matched;
  }
  return accounts[0]!;
}

/** B3：把发送参数收敛为 SMTP 信封字段（cc 透传 + 可选 HTML 正文） */
export function buildSmtpEnvelope(args: EmailSendArgs): {
  to: string;
  cc?: string;
  subject: string;
  text: string;
  html?: string;
} {
  const normalizeList = (value: string | string[] | undefined): string[] =>
    (Array.isArray(value) ? value : value ? [value] : [])
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  const to = normalizeList(args.to).join(', ');
  const cc = normalizeList(args.cc).join(', ');
  const html = args.htmlBody?.trim();
  return {
    to,
    ...(cc ? { cc } : {}),
    subject: args.subject,
    text: args.body,
    ...(html ? { html } : {}),
  };
}

function splitAddressList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/**
 * 邮件发送器
 */
export class EmailSender {
  private configService: EmailConfigService;

  constructor(configService: EmailConfigService) {
    this.configService = configService;
  }

  /**
   * 发送邮件
   */
  async send(args: EmailSendArgs): Promise<EmailSendResult> {
    this.checkRateLimit();

    // 日志脱敏：不记录正文和收件人
    logger.info('邮件发送', {
      to: '[REDACTED]',
      subject: args.subject,
      hasAttachments: !!args.attachments?.length,
    });

    try {
      // 获取配置（B4：支持按 accountId 选择账户；缺省沿用第一个账户）
      const accounts = this.configService.getAccounts();
      const account = selectEmailAccount(accounts, args.accountId);
      const envelope = buildSmtpEnvelope(args);
      const toList = splitAddressList(envelope.to);
      const ccList = splitAddressList(envelope.cc);
      if (toList.length === 0) {
        throw new MailError('SEND_FAILED', 'MAIL_SEND_FAILED: 收件人不能为空');
      }

      // B3：附件白名单与交付面统一（与 EmailChannel 共用同一校验）
      const attachments = this.resolveAttachments(args.attachments);
      const transportConfig = this.buildTransportConfig(account);
      const client = new SmtpClient(transportConfig);

      try {
        await client.connect();
        const messageId = await client.sendMail({
          to: toList,
          ...(ccList.length > 0 ? { cc: ccList } : {}),
          subject: envelope.subject,
          body: envelope.text,
          ...(envelope.html ? { htmlBody: envelope.html } : {}),
          attachments,
        });

        return {
          messageId: messageId ?? '',
          accepted: Array.from(new Set([...toList, ...ccList])),
          rejected: [],
        };
      } catch (error) {
        throw new MailError(
          'SEND_FAILED',
          `MAIL_SEND_FAILED: ${error instanceof Error ? error.message : String(error)}`
        );
      } finally {
        if (client.connected) {
          try {
            await client.quit();
          } catch {
            // @ignore-catch: 关闭连接失败不覆盖发送结果（SmtpClient.quit 内部已记录）
          }
        }
      }
    } catch (error) {
      // G-17：任何失败（含前置校验/账户选择/附件校验/发送失败）释放本次占位配额
      if (sendCountThisMinute > 0) sendCountThisMinute--;
      throw error;
    }
  }

  /**
   * 构建 channels/email SmtpClient 配置
   */
  private buildTransportConfig(account: EmailAccount): SmtpTransportConfig {
    assertKeyFingerprint(account);
    const host = account.smtpHost?.trim() ?? '';
    if (!host) {
      throw new MailError(
        'SEND_FAILED',
        'MAIL_SEND_FAILED: 邮箱账户未配置 smtpHost'
      );
    }
    const base: SmtpTransportConfig = {
      host,
      port: account.smtpPort || 587,
      secure: false,
      user: account.user ?? '',
      fromAddress: account.user ?? '',
      fromName: 'Liri',
      timeout: 30000,
    };
    if (account.authMethod === 'oauth2') {
      if (!account.accessToken) {
        throw new MailError(
          'AUTH_FAILED',
          'MAIL_AUTH_FAILED: OAuth2 账户缺少 accessToken，请重新授权邮箱账户'
        );
      }
      return {
        ...base,
        authMethod: 'oauth2',
        accessToken: account.accessToken,
      };
    }
    return {
      ...base,
      authMethod: 'login',
      // BUG-2：存储的是密文，认证前必须解密为明文
      pass: resolvePlainPassword(account.pass ?? ''),
    };
  }

  /**
   * B3 附件白名单：与交付面一致（`~/.pyapp/{output,downloads,attachments}`），
   * 拒绝任意绝对路径/上级目录穿越/符号链接逃逸；读取内容后交由 SmtpClient 打包 MIME。
   */
  private resolveAttachments(
    attachments: Array<{ path?: string; filename?: string }> | undefined
  ): SmtpAttachment[] {
    if (!attachments?.length) return [];
    return attachments.map((att) => {
      const checked = validateDeliveryAttachmentPath(att.path ?? '');
      if (!checked.ok) {
        throw new MailError(
          'SEND_FAILED',
          `MAIL_SEND_FAILED: ${checked.reason}`
        );
      }
      const ext =
        checked.attachment.filename.split('.').pop()?.toLowerCase() ?? '';
      return {
        filename: att.filename || checked.attachment.filename,
        content: readFileSync(checked.attachment.path),
        contentType: mimeTypeForExt(ext),
      };
    });
  }

  /**
   * 频率限制检查
   */
  private checkRateLimit(): void {
    const now = Date.now();
    if (now - minuteWindow > 60000) {
      sendCountThisMinute = 0;
      minuteWindow = now;
    }
    if (sendCountThisMinute >= 10) {
      throw new MailError(
        'SEND_FAILED',
        'MAIL_SEND_FAILED: 每分钟最多发送 10 封邮件'
      );
    }
    // G-17：检查与占位递增在同一同步段完成（无 await 间隙），并发请求不会全部通过检查突破限流
    sendCountThisMinute++;
  }
}
