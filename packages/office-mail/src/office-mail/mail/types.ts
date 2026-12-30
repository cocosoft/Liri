/**
 * mail 模块类型定义
 */

/** 邮箱账号配置 */
export interface EmailAccount {
  id: string;
  provider: 'gmail' | 'outlook' | 'custom';
  authMethod: 'password' | 'oauth2';

  // 密码模式
  smtpHost?: string;
  smtpPort?: number;
  user?: string;
  pass?: string;

  // OAuth2 模式
  clientId?: string;
  clientSecret?: string;
  refreshToken?: string;
  accessToken?: string;
  tokenExpiry?: number;

  imapHost?: string;
  imapPort?: number;
  /** 保存密文凭据时的密钥指纹（sha256 前 8 位），用于识别密钥变更 */
  storedFingerprint?: string;
}

/** 邮箱配置 */
export interface EmailConfig {
  accounts: EmailAccount[];
}

/** 邮件发送参数 */
export interface EmailSendArgs {
  to: string | string[];
  subject: string;
  body: string;
  /** B4：指定发件账户（缺省 = 配置中的第一个账户） */
  accountId?: string;
  /** B3：抄送（可选） */
  cc?: string[];
  /** B3：HTML 正文（可选；同时保留纯文本 body 供降级） */
  htmlBody?: string;
  attachments?: {
    path: string;
    filename?: string;
  }[];
}

/** 邮件发送结果 */
export interface EmailSendResult {
  messageId: string;
  accepted: string[];
  rejected: string[];
}

/** 邮件搜索参数 */
export interface EmailSearchArgs {
  folder?: string;
  query?: string;
  limit?: number;
}

/** 邮件状态枚举 */
export enum MailModuleStatus {
  UNINITIALIZED = 'uninitialized',
  READY = 'ready',
  DEGRADED = 'degraded',
  SHUTDOWN = 'shutdown',
}
