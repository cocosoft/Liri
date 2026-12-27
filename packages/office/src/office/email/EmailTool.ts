/**
 * 邮件工具 — EmailTool
 * SMTP 发送 + IMAP 读取 + OAuth2 认证
 *
 * 注册到 ToolManager，供 AI Agent 调用
 */

import { Logger, LogLevel } from '@openliri/infra/monitoring';
import { EmailSender } from './EmailSender';
import { EmailReader } from './EmailReader';
import { EmailConfigService } from './EmailConfigService';
import { buildImapClientConfig } from './imapConfig';
import { resolvePlainPassword } from './crypto';

import type {
  EmailSendArgs,
  EmailSendResult,
  EmailAccount,
} from '../mail/types';

const logger = new Logger({
  module: 'mail:tool',
  level: LogLevel.INFO,
});

/**
 * EmailTool
 * 邮件收发核心工具
 */
export class EmailTool {
  readonly sender: EmailSender;
  readonly reader: EmailReader;
  readonly configService: EmailConfigService;
  private readonly imapFlowLoader?: () => Promise<unknown>;

  constructor(imapFlowLoader?: () => Promise<unknown>) {
    this.configService = new EmailConfigService();
    this.sender = new EmailSender(this.configService);
    this.reader = new EmailReader(this.configService);
    this.imapFlowLoader = imapFlowLoader;
  }

  /**
   * 发送邮件（支持 OAuth2 + 附件）
   */
  async send(args: EmailSendArgs): Promise<EmailSendResult> {
    await this.configService.load();
    return this.sender.send(args);
  }

  /**
   * 读取收件箱（需 MAIL_IMAP flag）
   */
  async inbox(limit: number = 20) {
    return this.reader.inbox(limit);
  }

  /**
   * 搜索邮件
   */
  async search(query: string, limit: number = 20) {
    return this.reader.search(query, limit);
  }

  /**
   * 配置邮箱账户
   */
  async config(account: EmailAccount): Promise<void> {
    if (account.authMethod === 'oauth2') {
      logger.info('OAuth2 邮箱配置', { provider: account.provider });
    }
    await this.configService.addAccount(account);
  }

  /**
   * 获取已配置账户
   */
  getAccounts(): EmailAccount[] {
    return this.configService.getAccounts();
  }

  /**
   * IMAP 连通性测试
   * 在保存配置前验证凭据是否有效
   */
  async testConnection(
    account: Record<string, unknown>
  ): Promise<{ ok: boolean }> {
    let module: unknown;
    try {
      module = this.imapFlowLoader
        ? await this.imapFlowLoader()
        : await import('imapflow');
    } catch {
      throw new Error(
        'MAIL_MODULE: imapflow 未安装，无法测试 IMAP 连接。请运行 bun add imapflow'
      );
    }
    const { ImapFlow } = module as {
      ImapFlow: new (config: Record<string, unknown>) => {
        connect(): Promise<void>;
        logout(): Promise<void>;
        close(): void;
      };
    };

    // 与 EmailReader 使用同一份主机推导规则：imapHost 为空时从 smtpHost 推导（smtp→imap）；
    // 仅当两者都缺失时才回退默认 imap.gmail.com。
    const clientConfig = buildImapClientConfig(
      {
        imapHost: account.imapHost as string | undefined,
        smtpHost: account.smtpHost as string | undefined,
        imapPort: account.imapPort as number | undefined,
        user: account.user as string | undefined,
        pass: account.pass as string | undefined,
      },
      resolvePlainPassword(account.pass as string | undefined)
    );
    if (!clientConfig.host) clientConfig.host = 'imap.gmail.com';
    const client = new ImapFlow(clientConfig);

    try {
      await client.connect();
      await client.logout();
      return { ok: true };
    } finally {
      // 确保连接被关闭（即使 logout 失败）
      try {
        client.close();
      } catch {
        /* 忽略 */
      }
    }
  }
}
