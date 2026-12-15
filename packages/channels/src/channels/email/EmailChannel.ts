/**
 * EmailChannel 电子邮件通道
 * 对标 Hermes 的 Email 通道实现
 *
 * 使用 Node.js 内置 net/tls 模块实现 SMTP 协议，无需第三方库。
 * 支持：EHLO、AUTH LOGIN、STARTTLS、MIME 附件（base64）、HTML 邮件。
 */
import { EventEmitter } from 'events';
import { readFileSync } from 'fs';
import { basename } from 'path';
import { BaseChannelPlugin } from '@modules/channels/base';
import type {
  IChannelPlugin,
  IChannelInboundAdapter,
  MessageContext,
  ChannelMeta,
  ChannelCapabilities,
  SendResult,
  InteractiveCard,
} from '@modules/channels/types';
import { fetchImapInbox, collectThreadReferences } from './imapClient';
import { SmtpClient, mimeTypeForExt } from './smtpTransport';
import {
  extractEmailAccounts,
  listEnabledEmailAccounts,
  selectEmailChannelAccount,
  type NamedEmailAccount,
} from './accounts';
import { validateDeliveryAttachmentPath } from '@openliri/infra/security/attachmentPathGuard';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { handleError } from '@openliri/infra/error';
import { setEmailRuntime, clearEmailRuntime } from './runtime';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('channels:email:EmailChannel');

/** B4-5：账户 IMAP 入站参数（每账户独立轮询实例） */
interface ResolvedImapConfig {
  host: string;
  port: number;
  secure: boolean;
  starttls: boolean;
  authMethod: 'login' | 'oauth2';
  accessToken: string;
  user: string;
  pass: string;
  mailbox: string;
  limit?: number;
  accountId?: string;
}

/** 显式配置了 IMAP 字段（用于决定连接时是否启动入站轮询，避免 SMTP-only 配置空转） */
function hasExplicitImapFields(record: Record<string, unknown>): boolean {
  const hasText = (key: string): boolean =>
    typeof record[key] === 'string' && (record[key] as string).trim() !== '';
  return (
    hasText('imapHost') ||
    hasText('imapUser') ||
    record['imapPort'] !== undefined ||
    record['imapStartTls'] === true ||
    hasText('imapMailbox') ||
    record['imapAuthMethod'] === 'oauth2' ||
    hasText('imapAccessToken')
  );
}

function hasExplicitImapConfig(config: Record<string, unknown>): boolean {
  if (hasExplicitImapFields(config)) return true;
  return extractEmailAccounts(config).some(
    (account) =>
      account.enabled !== false &&
      hasExplicitImapFields(account as unknown as Record<string, unknown>)
  );
}

/** B4-5：按账户构建 IMAP 入站配置（缺省字段回落通道级配置/账户 SMTP 字段） */
function buildImapConfigForAccount(
  config: Record<string, unknown>,
  account: NamedEmailAccount | null
): ResolvedImapConfig {
  const imapSecure = account?.imapSecure ?? config['imapSecure'] !== false;
  const imapHost = String(
    account?.imapHost ??
      config['imapHost'] ??
      account?.host ??
      config['host'] ??
      ''
  ).trim();
  const imapPort = Number(
    account?.imapPort ?? config['imapPort'] ?? (imapSecure ? 993 : 143)
  );
  const imapAuthMethod =
    account?.imapAuthMethod ??
    (config['imapAuthMethod'] === 'oauth2' || config['imapOAuth'] === true
      ? ('oauth2' as const)
      : ('login' as const));
  const limit =
    typeof account?.imapLimit === 'number'
      ? account.imapLimit
      : typeof config['imapLimit'] === 'number'
        ? (config['imapLimit'] as number)
        : undefined;
  return {
    host: imapHost,
    port: Number.isFinite(imapPort) ? imapPort : imapSecure ? 993 : 143,
    secure: imapSecure,
    starttls:
      !imapSecure && (account?.imapStartTls ?? config['imapStartTls'] === true),
    authMethod: imapAuthMethod,
    accessToken: String(
      account?.imapAccessToken ??
        config['imapAccessToken'] ??
        config['accessToken'] ??
        ''
    ),
    user: String(
      account?.imapUser ??
        config['imapUser'] ??
        account?.user ??
        config['user'] ??
        ''
    ).trim(),
    pass: String(
      account?.imapPass ??
        config['imapPass'] ??
        account?.pass ??
        config['pass'] ??
        ''
    ),
    mailbox: String(account?.imapMailbox ?? config['imapMailbox'] ?? 'INBOX'),
    ...(limit !== undefined ? { limit } : {}),
    ...(account ? { accountId: account.id } : {}),
  };
}

/** B4：解析邮件通道配置中的账户列表与当前选中账户（未知显式账户 ⇒ selected=null） */
function resolveEmailAccountSelection(config: Record<string, unknown>): {
  accounts: NamedEmailAccount[];
  requested?: string;
  selected: NamedEmailAccount | null;
} {
  const accounts = extractEmailAccounts(config);
  const requested =
    typeof config['activeAccountId'] === 'string'
      ? config['activeAccountId']
      : typeof config['accountId'] === 'string'
        ? config['accountId']
        : undefined;
  return {
    accounts,
    ...(requested !== undefined ? { requested } : {}),
    selected: selectEmailChannelAccount(accounts, requested),
  };
}

/**
 * Email 配置
 */
export interface EmailConfig {
  enabled: boolean;
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  fromAddress: string;
  fromName: string;
  maxRetries: number;
  timeout: number;
}

/**
 * Email 消息
 */
export interface EmailMessage {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  htmlBody?: string;
  attachments?: Array<{
    filename: string;
    content: Buffer | string;
    contentType?: string;
  }>;
  messageId?: string;
  status?: 'queued' | 'sent' | 'delivered' | 'failed';
  timestamp: number;
}

/**
 * Email 通道（遗留 EventEmitter 类，保持向后兼容）
 */
export class EmailChannel extends EventEmitter {
  private config: EmailConfig;
  private connected: boolean = false;

  constructor(config?: Partial<EmailConfig>) {
    super();

    this.config = {
      enabled: config?.enabled || false,
      host: config?.host || '',
      port: config?.port || 587,
      secure: config?.secure ?? false,
      user: config?.user || '',
      pass: config?.pass || '',
      fromAddress: config?.fromAddress || '',
      fromName: config?.fromName || 'Liri',
      maxRetries: config?.maxRetries ?? 3,
      timeout: config?.timeout ?? 30000,
    };
  }

  /**
   * 连接到 SMTP 服务器
   */
  async connect(): Promise<boolean> {
    if (!this.config.enabled) return false;

    if (!this.config.host || !this.config.user || !this.config.pass) {
      this.emit('error', { message: 'SMTP 配置不完整' });
      return false;
    }

    this.connected = true;
    this.emit('connected', {
      host: this.config.host,
      port: this.config.port,
    });

    return true;
  }

  /**
   * 断开连接
   */
  async disconnect(): Promise<void> {
    this.connected = false;
    this.emit('disconnected', {});
  }

  /**
   * 发送 Email
   */
  async sendMessage(target: string, text: string): Promise<boolean> {
    if (!this.connected) return false;

    const message: EmailMessage = {
      to: target.split(',').map((t) => t.trim()),
      subject: 'Liri 消息通知',
      body: text,
      status: 'queued',
      timestamp: Date.now(),
    };

    this.emit('message:sent', message);

    return true;
  }

  /**
   * 发送格式化 HTML 邮件
   */
  async sendHtml(
    target: string,
    subject: string,
    html: string
  ): Promise<boolean> {
    if (!this.connected) return false;

    const message: EmailMessage = {
      to: target.split(',').map((t) => t.trim()),
      subject,
      body: html.replace(/<[^>]*>/g, ''),
      htmlBody: html,
      status: 'queued',
      timestamp: Date.now(),
    };

    this.emit('message:sent', message);

    return true;
  }

  /**
   * 获取通道状态
   */
  getStatus(): Record<string, unknown> {
    return {
      name: 'email',
      type: 'email',
      enabled: this.config.enabled,
      connected: this.connected,
      host: this.config.host,
      fromAddress: this.config.fromAddress,
    };
  }
}

export const emailChannel = new EmailChannel();

const EMAIL_META: ChannelMeta = {
  id: 'email',
  displayName: 'Email',
  vendor: 'SMTP',
  vendorSite: '',
  icon: 'email',
  markdownCapable: true,
  maxMessageLength: 100000,
  supportedMessageTypes: ['text', 'markdown', 'file'],
};

const EMAIL_CAPABILITIES: ChannelCapabilities = {
  directMessage: true,
  groupMessage: false,
  groupMention: false,
  threading: false,
  reactions: false,
  interactive: false,
  voiceCall: false,
  fileUpload: true,
  imageMessage: true,
  webhook: false,
};

class EmailChannelPlugin extends BaseChannelPlugin {
  readonly id = 'email';
  readonly meta = EMAIL_META;
  readonly capabilities = EMAIL_CAPABILITIES;

  private smtpClient: SmtpClient | null = null;
  private smtpConfig: {
    host: string;
    port: number;
    secure: boolean;
    user: string;
    pass: string;
    authMethod?: 'login' | 'oauth2';
    accessToken?: string;
    fromAddress: string;
    fromName: string;
    timeout: number;
  } | null = null;
  private _connected = false;

  constructor() {
    super();

    this.security = {
      ...this.security,
      // 默认收紧为白名单（未配置 allowFrom 时拒绝入站）；仅显式配置才放开
      dmPolicy: 'allowlist' as const,
      allowFrom: [],
      maxPairingAttempts: 3,
      resolveSender: async (sender: Record<string, unknown>) => {
        // 身份必须取发件人地址（from），不是收件人地址（to）
        const from =
          typeof sender['from'] === 'string' ? sender['from'].trim() : '';
        const userId = from || 'unknown';
        const allowFrom = this.security.allowFrom ?? [];
        const normalized = from.toLowerCase();
        const isApproved =
          allowFrom.includes('*') ||
          (from !== '' &&
            allowFrom.some(
              (entry) => entry.trim().toLowerCase() === normalized
            ));
        return { userId, displayName: userId, isApproved };
      },
    };
  }

  /**
   * B2-2 / B4-5：IMAP 入站轮询适配器（基于内置 net/tls 客户端；增量按 Message-ID 去重）。
   * 多账户配置下，每个启用账户各起一个独立轮询实例（独立去重集合/在途守卫与错误隔离）。
   */
  protected override createInboundAdapter(): IChannelInboundAdapter {
    let runtimes: Array<{
      accountId?: string;
      timer: ReturnType<typeof setInterval>;
    }> = [];
    let handler: ((message: MessageContext) => Promise<void>) | null = null;
    const self = this;

    const clearTimers = (): void => {
      for (const runtime of runtimes) clearInterval(runtime.timer);
      runtimes = [];
    };

    const createPoller = (imapConfig: ResolvedImapConfig) => {
      let polling = false;
      const seenMessageIds = new Set<string>();
      return async (): Promise<void> => {
        if (polling) return;
        polling = true;
        try {
          const messages = await fetchImapInbox(imapConfig);
          for (const msg of messages) {
            const dedupeKey = msg.messageId || `uid:${msg.uid}`;
            if (seenMessageIds.has(dedupeKey)) continue;
            seenMessageIds.add(dedupeKey);
            const timestamp = msg.date ? Date.parse(msg.date) : Number.NaN;
            const message: MessageContext = {
              channelId: 'email',
              senderId: msg.from || 'unknown',
              senderName: msg.from || 'unknown',
              conversationId: msg.from || 'unknown',
              messageId: msg.messageId || `imap:${msg.uid}`,
              messageType: 'text',
              content: msg.body || msg.subject,
              timestamp: Number.isFinite(timestamp) ? timestamp : Date.now(),
              isDirectMessage: true,
              rawPayload: {
                ...msg,
                threadReferences: collectThreadReferences(msg),
                ...(imapConfig.accountId
                  ? { accountId: imapConfig.accountId }
                  : {}),
              },
            };
            if (handler) {
              await handler(message);
            } else {
              await self.handleIncomingMessage(message);
            }
          }
        } catch (error) {
          // @ignore-catch — 轮询失败（网络/认证抖动）仅记 warn，下一轮重试；不停止监听
          self.logger.warning('[email] IMAP 轮询失败，稍后重试', {
            accountId: imapConfig.accountId,
            error: error instanceof Error ? error.message : String(error),
          });
        } finally {
          polling = false;
        }
      };
    };

    return {
      protocol: 'polling',

      get isListening(): boolean {
        return self.inboundListening;
      },

      setMessageHandler: (
        nextHandler: (message: MessageContext) => Promise<void>
      ) => {
        handler = nextHandler;
        self.setMessageHandler(nextHandler);
      },

      start: async (config: Record<string, unknown>): Promise<void> => {
        const { accounts, requested, selected } =
          resolveEmailAccountSelection(config);
        if (requested?.trim() && !selected) {
          throw new AppError(
            `Email: 未找到指定邮箱账户: ${requested}`,
            ErrorCategory.VALIDATION,
            ErrorSeverity.HIGH,
            'INVALID_INPUT',
            { channel: 'email', accountId: requested }
          );
        }

        // B4-5：多账户 ⇒ 全部启用账户并行；无账户数组 ⇒ 沿用单配置回落
        const enabledAccounts = listEnabledEmailAccounts(accounts);
        const targets: Array<NamedEmailAccount | null> =
          accounts.length > 0
            ? enabledAccounts.length > 0
              ? enabledAccounts
              : selected
                ? [selected]
                : []
            : [null];

        const validConfigs: ResolvedImapConfig[] = [];
        let firstError: AppError | null = null;
        for (const account of targets) {
          const imapConfig = buildImapConfigForAccount(config, account);
          if (!imapConfig.host || !imapConfig.user) {
            const invalid = new AppError(
              'EmailChannel IMAP 入站配置缺少 imapHost/user',
              ErrorCategory.CONFIGURATION,
              ErrorSeverity.HIGH,
              'IMAP_CONFIG_INVALID'
            );
            if (targets.length === 1) throw invalid;
            firstError ??= invalid;
            self.logger.warning('邮件账户 IMAP 配置不完整，跳过该账户', {
              accountId: account?.id,
            });
            continue;
          }
          validConfigs.push(imapConfig);
        }
        if (validConfigs.length === 0) {
          throw (
            firstError ??
            new AppError(
              'EmailChannel IMAP 入站配置缺少 imapHost/user',
              ErrorCategory.CONFIGURATION,
              ErrorSeverity.HIGH,
              'IMAP_CONFIG_INVALID'
            )
          );
        }

        clearTimers();
        self.setInboundListening(true);
        const rawInterval = Number(config['imapPollIntervalMs'] ?? 30000);
        const intervalMs =
          Number.isFinite(rawInterval) && rawInterval >= 10
            ? rawInterval
            : 30000;
        for (const imapConfig of validConfigs) {
          const pollOnce = createPoller(imapConfig);
          const timer = setInterval(() => {
            void pollOnce();
          }, intervalMs);
          (timer as unknown as { unref?: () => void }).unref?.();
          runtimes.push({
            ...(imapConfig.accountId
              ? { accountId: imapConfig.accountId }
              : {}),
            timer,
          });
          // 首次立即拉取（不等待首个间隔）
          void pollOnce();
        }
      },

      stop: async (): Promise<void> => {
        clearTimers();
        self.setInboundListening(false);
      },
    };
  }

  protected getDefaultConfig(): Record<string, unknown> {
    return {
      host: '',
      port: 587,
      secure: false,
      user: '',
      pass: '',
      fromAddress: '',
      fromName: 'Liri',
      maxRetries: 3,
      timeout: 30000,
    };
  }

  protected validateConfig(config: Record<string, unknown>): string[] {
    const errors: string[] = [];
    const { accounts, requested, selected } =
      resolveEmailAccountSelection(config);
    if (accounts.length === 0) {
      if (!config['host']) errors.push('缺少 host (SMTP 服务器地址)');
      if (!config['user']) errors.push('缺少 user (SMTP 用户名)');
      if (!config['pass']) errors.push('缺少 pass (SMTP 密码)');
      if (!config['fromAddress']) {
        errors.push('缺少 fromAddress (发件人邮箱)');
      }
      return errors;
    }
    if (requested?.trim() && !selected) {
      errors.push(`未找到指定邮箱账户: ${requested}`);
      return errors;
    }
    if (!selected) return errors;
    if (!selected.host) errors.push('缺少 host (SMTP 服务器地址)');
    if (!selected.user) errors.push('缺少 user (SMTP 用户名)');
    if (selected.authMethod === 'oauth2') {
      if (!selected.accessToken) errors.push('缺少 accessToken (OAuth2)');
    } else if (!selected.pass) {
      errors.push('缺少 pass (SMTP 密码)');
    }
    if (!selected.fromAddress) errors.push('缺少 fromAddress (发件人邮箱)');
    return errors;
  }

  protected async onConnect(config: Record<string, unknown>): Promise<void> {
    const { requested, selected } = resolveEmailAccountSelection(config);
    if (requested?.trim() && !selected) {
      throw new AppError(
        `Email: 未找到指定邮箱账户: ${requested}`,
        ErrorCategory.VALIDATION,
        ErrorSeverity.HIGH,
        'INVALID_INPUT',
        { channel: 'email', accountId: requested }
      );
    }
    const authMethod =
      selected?.authMethod ??
      (config['authMethod'] === 'oauth2' || config['oauth2'] === true
        ? ('oauth2' as const)
        : ('login' as const));
    this.smtpConfig = {
      host: selected?.host || (config['host'] as string) || '',
      port: selected?.port || (config['port'] as number) || 587,
      secure: selected?.secure ?? ((config['secure'] as boolean) || false),
      user: selected?.user || (config['user'] as string) || '',
      pass: selected?.pass || (config['pass'] as string) || '',
      authMethod,
      accessToken:
        selected?.accessToken ??
        String(
          config['accessToken'] ??
            config['oauthAccessToken'] ??
            config['smtpAccessToken'] ??
            ''
        ),
      fromAddress:
        selected?.fromAddress || (config['fromAddress'] as string) || '',
      fromName: selected?.fromName || (config['fromName'] as string) || 'Liri',
      timeout: (config['timeout'] as number) || 30000,
    };

    const missing: string[] = [];
    if (!this.smtpConfig.host) missing.push('host');
    if (!this.smtpConfig.user) missing.push('user');
    if (authMethod === 'oauth2') {
      if (!this.smtpConfig.accessToken) missing.push('accessToken');
    } else if (!this.smtpConfig.pass) {
      missing.push('pass');
    }
    if (missing.length > 0) {
      throw new AppError(
        'Email: SMTP 配置不完整',
        ErrorCategory.VALIDATION,
        ErrorSeverity.HIGH,
        'INVALID_INPUT',
        { channel: 'email', missing }
      );
    }

    this.smtpClient = new SmtpClient(this.smtpConfig);

    try {
      await this.smtpClient.connect();
      this._connected = true;
      setEmailRuntime({ status: 'active', startedAt: Date.now() });
      this.logger.info('邮件通道已连接（SMTP）');

      await emailChannel.connect();
      // B2-2 / B4-5：显式配置了 IMAP 入站时随连接启动轮询（多账户并行）
      if (hasExplicitImapConfig(config)) {
        await this.inbound.start(config);
      }
    } catch (err) {
      if (this.inbound?.isListening) {
        await this.inbound.stop();
      }
      this._connected = false;
      this.smtpClient = null;
      if (err instanceof AppError) throw err;
      throw new AppError(
        `Email: SMTP 连接失败 — ${(err as Error).message}`,
        ErrorCategory.API,
        ErrorSeverity.HIGH,
        'CONNECTION_FAILED',
        { channel: 'email', host: this.smtpConfig.host }
      );
    }
  }

  protected override async onDisconnect(): Promise<void> {
    if (this.inbound?.isListening) {
      await this.inbound.stop();
    }
    if (this.smtpClient) {
      try {
        await this.smtpClient.quit();
      } catch (err) {
        await handleError(err, {
          module: 'channels:email',
          action: 'onDisconnect',
        });
      }
      this.smtpClient = null;
    }
    this._connected = false;
    clearEmailRuntime();
    await emailChannel.disconnect();
  }

  protected override async checkHealth(): Promise<{
    healthy: boolean;
    latencyMs: number;
  }> {
    const start = Date.now();
    return { healthy: this._connected, latencyMs: Date.now() - start };
  }

  protected async sendTextMessage(
    target: string,
    content: string
  ): Promise<SendResult> {
    if (!this._connected || !this.smtpClient) {
      return { success: false, error: 'SMTP 未连接' };
    }

    try {
      const recipients = target
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      if (recipients.length === 0) {
        return { success: false, error: '收件人地址为空' };
      }

      const messageId = await this.smtpClient.sendMail({
        to: recipients,
        subject: 'Liri 消息通知',
        body: content,
      });

      return { success: true, messageId };
    } catch (err) {
      await handleError(err, {
        module: 'channels:email',
        action: 'sendTextMessage',
        context: { target },
      });
      return { success: false, error: (err as Error).message };
    }
  }

  protected override async sendMarkdownMessage(
    target: string,
    content: string
  ): Promise<SendResult> {
    if (!this._connected || !this.smtpClient) {
      return { success: false, error: 'SMTP 未连接' };
    }

    try {
      const recipients = target
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      if (recipients.length === 0) {
        return { success: false, error: '收件人地址为空' };
      }

      /* 将 Markdown 转为简单 HTML */
      const htmlBody = mdToSimpleHtml(content);

      const messageId = await this.smtpClient.sendMail({
        to: recipients,
        subject: 'Liri 消息',
        body: content,
        htmlBody,
      });

      return { success: true, messageId };
    } catch (err) {
      await handleError(err, {
        module: 'channels:email',
        action: 'sendMarkdownMessage',
        context: { target },
      });
      return { success: false, error: (err as Error).message };
    }
  }

  protected async sendImageMessage(
    target: string,
    imageUrl: string
  ): Promise<SendResult> {
    if (!this._connected || !this.smtpClient) {
      return { success: false, error: 'SMTP 未连接' };
    }

    try {
      const recipients = target
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      if (recipients.length === 0) {
        return { success: false, error: '收件人地址为空' };
      }

      let imageBuffer: Buffer;
      let contentType = 'image/png';
      let filename = 'image.png';

      if (imageUrl.startsWith('http://') || imageUrl.startsWith('https://')) {
        const resp = await fetch(imageUrl);
        if (!resp.ok) {
          return { success: false, error: `下载图片失败: ${resp.status}` };
        }
        const arrayBuffer = await resp.arrayBuffer();
        imageBuffer = Buffer.from(arrayBuffer);

        const ext = imageUrl.split('.').pop()?.toLowerCase() || 'png';
        filename = `image.${ext}`;
        contentType = mimeTypeForExt(ext);
      } else {
        /* 本地文件：与 OfficeMail 共用交付面白名单（防任意路径外发） */
        const checked = validateDeliveryAttachmentPath(imageUrl);
        if (!checked.ok) {
          return { success: false, error: checked.reason };
        }
        imageBuffer = readFileSync(checked.attachment.path);
        const ext =
          checked.attachment.filename.split('.').pop()?.toLowerCase() || 'png';
        filename = checked.attachment.filename;
        contentType = mimeTypeForExt(ext);
      }

      const messageId = await this.smtpClient.sendMail({
        to: recipients,
        subject: 'Liri 图片消息',
        body: `[图片] ${imageUrl}`,
        attachments: [{ filename, content: imageBuffer, contentType }],
      });

      return { success: true, messageId };
    } catch (err) {
      await handleError(err, {
        module: 'channels:email',
        action: 'sendImageMessage',
        context: { target },
      });
      return { success: false, error: (err as Error).message };
    }
  }

  protected async sendFileMessage(
    target: string,
    filePath: string
  ): Promise<SendResult> {
    if (!this._connected || !this.smtpClient) {
      return { success: false, error: 'SMTP 未连接' };
    }

    try {
      const recipients = target
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      if (recipients.length === 0) {
        return { success: false, error: '收件人地址为空' };
      }

      let fileBuffer: Buffer;
      let filename: string;
      let contentType: string;

      if (filePath.startsWith('http://') || filePath.startsWith('https://')) {
        const resp = await fetch(filePath);
        if (!resp.ok) {
          return { success: false, error: `下载文件失败: ${resp.status}` };
        }
        const arrayBuffer = await resp.arrayBuffer();
        fileBuffer = Buffer.from(arrayBuffer);
        filename = basename(filePath) || 'file.bin';
        const ext = filename.split('.').pop()?.toLowerCase() || 'bin';
        contentType = mimeTypeForExt(ext);
      } else {
        const checked = validateDeliveryAttachmentPath(filePath);
        if (!checked.ok) {
          return { success: false, error: checked.reason };
        }
        fileBuffer = readFileSync(checked.attachment.path);
        filename = checked.attachment.filename;
        const ext = filename.split('.').pop()?.toLowerCase() || 'bin';
        contentType = mimeTypeForExt(ext);
      }

      const messageId = await this.smtpClient.sendMail({
        to: recipients,
        subject: 'Liri 文件消息',
        body: `附件: ${filename}`,
        attachments: [{ filename, content: fileBuffer, contentType }],
      });

      return { success: true, messageId };
    } catch (err) {
      await handleError(err, {
        module: 'channels:email',
        action: 'sendFileMessage',
        context: { target, filePath },
      });
      return { success: false, error: (err as Error).message };
    }
  }

  protected override async sendInteractiveMessage(
    target: string,
    card: InteractiveCard
  ): Promise<SendResult> {
    if (!this._connected || !this.smtpClient) {
      return { success: false, error: 'SMTP 未连接' };
    }

    try {
      const recipients = target
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      if (recipients.length === 0) {
        return { success: false, error: '收件人地址为空' };
      }

      let buttonsHtml = '';
      if (card.buttons && card.buttons.length > 0) {
        buttonsHtml = card.buttons
          .map(
            (b) =>
              `<p style="margin:4px 0"><a href="${escapeHtml(b.value)}" style="display:inline-block;padding:8px 16px;background:#5865f2;color:#fff;text-decoration:none;border-radius:4px">${escapeHtml(b.text)}</a></p>`
          )
          .join('\n');
      }

      const htmlBody = `<div style="font-family:sans-serif;max-width:600px"><h2>${escapeHtml(card.title)}</h2><p>${escapeHtml(card.content)}</p>${buttonsHtml}</div>`;

      const messageId = await this.smtpClient.sendMail({
        to: recipients,
        subject: card.title,
        body: `${card.title}\n\n${card.content}`,
        htmlBody,
      });

      return { success: true, messageId };
    } catch (err) {
      await handleError(err, {
        module: 'channels:email',
        action: 'sendInteractiveMessage',
        context: { target },
      });
      return { success: false, error: (err as Error).message };
    }
  }
}

/**
 * 将 Markdown 文本转为简单 HTML（内联样式，适合邮件）
 */
function mdToSimpleHtml(md: string): string {
  let html = escapeHtml(md);

  /* 代码块 */
  html = html.replace(/```(\w*)\n?([\s\S]*?)```/g, (_m, _lang, code) => {
    return `<pre style="background:#f5f5f5;padding:8px;border-radius:4px;overflow-x:auto"><code>${escapeHtml(code.trim())}</code></pre>`;
  });

  /* 行内代码 */
  html = html.replace(
    /`([^`]+)`/g,
    '<code style="background:#f5f5f5;padding:2px 4px;border-radius:3px">$1</code>'
  );

  /* 加粗 */
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

  /* 斜体 */
  html = html.replace(/\*([^*]+)\*/g, '<em>$1</em>');

  /* 链接 */
  html = html.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');

  /* 换行 */
  html = html.replace(/\n\n/g, '</p><p>');
  html = html.replace(/\n/g, '<br>');

  return `<div style="font-family:sans-serif;max-width:600px"><p>${html}</p></div>`;
}

/**
 * HTML 转义
 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function createEmailChannel(): IChannelPlugin {
  return new EmailChannelPlugin();
}

export const emailChannelPlugin = createEmailChannel();
