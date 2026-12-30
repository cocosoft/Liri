/**
 * mail 域 HTTP API 的领域服务（A6-1-2a 归位）
 *
 * 业务逻辑（邮箱配置校验/加密/连通性测试/保存、读取脱敏、清除、发送、已发送记录、
 * 读标记、搜索、收件箱/刷新）集中在 `@openliri/office`；app 的 HTTP 外壳只保留
 * 请求解析、状态码/错误体映射与 `sendApiError`。
 *
 * 可测性：依赖经 `MailApiDeps` 注入（默认使用真实 EmailTool / crypto / 文件落盘）。
 */
import * as fs from 'fs';
import * as path from 'path';

import { getLogger } from '@openliri/kernel/loggerFacade.js';
import { resolvePyappHome } from '@openliri/infra/environment';

import { EmailTool } from '../../email/EmailTool';
import { encryptPassword } from '../../email/crypto';
import {
  getSentMails,
  recordSentMail,
  type SentMailEntry,
} from '../../doc/officeSentRecorder';
import type {
  EmailAccount,
  EmailConfig,
  EmailSendArgs,
  EmailSendResult,
} from '../types';

const logger = getLogger('office:mail:api');

/** 归一化邮件列表 limit：有限正数取整，否则回退默认 20 */
function normalizeMailLimit(limit: number, fallback = 20): number {
  const normalized = Number.isFinite(limit) ? Math.floor(limit) : NaN;
  return Number.isFinite(normalized) && normalized > 0 ? normalized : fallback;
}

/** EmailTool 最小结构（便于单测注入 fake） */
export interface MailEmailToolLike {
  configService: {
    load(): Promise<EmailConfig>;
    save(config: EmailConfig): Promise<void>;
  };
  getAccounts(): EmailAccount[];
  config(account: EmailAccount): Promise<void>;
  testConnection(account: Record<string, unknown>): Promise<{ ok: boolean }>;
  reader: {
    markRead(uid: number, read: boolean): Promise<void>;
    deleteMessage(uid: number): Promise<void>;
    detail?: (uid: number) => Promise<unknown>;
    downloadAttachment?: (
      uid: number,
      part: string
    ) => Promise<{
      filename: string;
      contentType?: string;
      buffer: Buffer;
    }>;
  };
  search(query: string, limit?: number): Promise<unknown[]>;
  inbox(limit?: number): Promise<unknown[]>;
  send(args: EmailSendArgs): Promise<EmailSendResult>;
}

/** mail 领域服务可注入依赖 */
export interface MailApiDeps {
  createEmailTool: () => MailEmailToolLike;
  encryptPassword: (plaintext: string) => string;
  /** 应用主目录（默认 `~/.pyapp`；清除配置时定位 office/config/email.json 与 sent.json） */
  officeHome: () => string;
  recordSentMail: (entry: {
    to: string;
    subject: string;
    messageId?: string;
  }) => void;
  getSentMails: () => SentMailEntry[];
}

const defaultDeps: MailApiDeps = {
  createEmailTool: () => new EmailTool(),
  encryptPassword,
  officeHome: resolvePyappHome,
  recordSentMail,
  getSentMails,
};

/** 脱敏后的账户视图（不返回密码/令牌；保留非敏感连接字段供配置表单编辑回填） */
export interface SafeMailAccount {
  /** issue #633：账户唯一 id（多账户编辑/删除/发信选择；单账户响应兼容省略） */
  id?: string;
  provider: EmailAccount['provider'];
  user?: string;
  authMethod: EmailAccount['authMethod'];
  smtpHost?: string;
  smtpPort?: number;
  imapHost?: string;
  imapPort?: number;
}

export type SaveMailConfigResult =
  | { ok: true; accountCount: number }
  | {
      ok: false;
      reason: 'invalid-email' | 'missing-password' | 'connection-test-failed';
      message: string;
    };

/**
 * 保存邮箱配置：校验 → 明文 IMAP 连通性测试 → 加密密码 → 幂等清空后写入
 */
export async function saveMailConfig(
  body: Record<string, unknown>,
  deps: MailApiDeps = defaultDeps
): Promise<SaveMailConfigResult> {
  const emailAddress = body['emailAddress'];
  if (
    typeof emailAddress !== 'string' ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailAddress)
  ) {
    return {
      ok: false,
      reason: 'invalid-email',
      message: '邮箱地址格式不正确',
    };
  }
  const password = body['password'];
  if (!password) {
    return { ok: false, reason: 'missing-password', message: '密码不能为空' };
  }

  const provider: EmailAccount['provider'] =
    body['provider'] === 'outlook' || body['provider'] === 'custom'
      ? body['provider']
      : 'gmail';
  const account: EmailAccount = {
    id: `acct-${Date.now()}`,
    provider,
    authMethod:
      (body['authMethod'] as EmailAccount['authMethod']) || 'password',
    user: emailAddress,
  };
  // 明文密码先用于下方 IMAP 连通性测试，通过后再加密落盘（BUG-2/G-7）
  account.pass = String(password);

  const explicitHost = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() ? value.trim() : undefined;
  const explicitPort = (value: unknown, fallback: number): number => {
    const port = Number(value);
    return Number.isInteger(port) && port >= 1 && port <= 65535
      ? port
      : fallback;
  };

  // 填充 SMTP/IMAP 默认值：按 provider 明确分支（outlook 必须 Office 365，不能落入 Gmail 兜底），
  // 显式传入的主机/端口优先生效；custom 未填 smtpHost 时保留历史 Gmail 兜底。
  if (provider === 'gmail') {
    account.smtpHost = explicitHost(body['smtpHost']) ?? 'smtp.gmail.com';
    account.smtpPort = explicitPort(body['smtpPort'], 587);
    account.imapHost = explicitHost(body['imapHost']) ?? 'imap.gmail.com';
    account.imapPort = explicitPort(body['imapPort'], 993);
  } else if (provider === 'outlook') {
    account.smtpHost = explicitHost(body['smtpHost']) ?? 'smtp.office365.com';
    account.smtpPort = explicitPort(body['smtpPort'], 587);
    account.imapHost =
      explicitHost(body['imapHost']) ?? 'outlook.office365.com';
    account.imapPort = explicitPort(body['imapPort'], 993);
  } else if (!explicitHost(body['smtpHost'])) {
    account.smtpHost = 'smtp.gmail.com';
    account.smtpPort = explicitPort(body['smtpPort'], 587);
    account.imapHost = explicitHost(body['imapHost']) ?? 'imap.gmail.com';
    account.imapPort = explicitPort(body['imapPort'], 993);
  } else {
    account.smtpHost = explicitHost(body['smtpHost'])!;
    account.smtpPort = explicitPort(body['smtpPort'], 587);
    account.imapHost = explicitHost(body['imapHost']) ?? '';
    account.imapPort = explicitPort(body['imapPort'], 993);
  }

  const emailTool = deps.createEmailTool();
  try {
    await emailTool.testConnection(
      account as unknown as Record<string, unknown>
    );
  } catch (connErr) {
    return {
      ok: false,
      reason: 'connection-test-failed',
      message: `连接测试失败：${
        connErr instanceof Error ? connErr.message : String(connErr)
      }`,
    };
  }

  // 连接测试通过后再加密密码落盘（BUG-2：禁止密文参与认证测试）
  account.pass = deps.encryptPassword(String(password));

  // B4-3：给定 accountId ⇒ 多账户 upsert（保留其余账户）；缺省沿用旧「清空后写入」语义
  const requestedAccountId =
    typeof body['accountId'] === 'string' && body['accountId'].trim()
      ? body['accountId'].trim()
      : '';
  if (requestedAccountId) {
    const config = await emailTool.configService.load();
    const matchIndex = config.accounts.findIndex(
      (item) => item.id === requestedAccountId || item.user === emailAddress
    );
    const mergedAccount: EmailAccount = {
      ...account,
      id:
        matchIndex >= 0 ? config.accounts[matchIndex]!.id : requestedAccountId,
    };
    if (matchIndex >= 0) {
      config.accounts[matchIndex] = mergedAccount;
    } else {
      config.accounts.push(mergedAccount);
    }
    await emailTool.configService.save(config);
    return { ok: true, accountCount: config.accounts.length };
  }

  // 幂等单账户覆盖：读取现有配置后直接写为 [account]。
  // 不能依赖 getAccounts()：每次请求新建 EmailTool 尚未 load()，getAccounts() 恒为 []，
  // 随后 config(account)→addAccount() 会读旧文件再 push，导致重复保存累积重复账户。
  const config = await emailTool.configService.load();
  config.accounts = [account];
  await emailTool.configService.save(config);
  return { ok: true, accountCount: config.accounts.length };
}

/** 读取邮箱配置（脱敏） */
export async function readMailConfig(
  deps: MailApiDeps = defaultDeps
): Promise<SafeMailAccount[]> {
  const emailTool = deps.createEmailTool();
  await emailTool.configService.load();
  const accounts = emailTool.getAccounts();
  return accounts.map((account, index) => ({
    // 单账户保持既有无 id 响应契约；多账户返回 id 供编辑/删除/发信选择
    ...(accounts.length > 1
      ? { id: account.id || account.user || `account-${index + 1}` }
      : {}),
    provider: account.provider,
    user: account.user,
    authMethod: account.authMethod,
    ...(account.smtpHost !== undefined ? { smtpHost: account.smtpHost } : {}),
    ...(account.smtpPort !== undefined ? { smtpPort: account.smtpPort } : {}),
    ...(account.imapHost !== undefined ? { imapHost: account.imapHost } : {}),
    ...(account.imapPort !== undefined ? { imapPort: account.imapPort } : {}),
  }));
}

/** 清除邮箱配置与已发送记录文件；指定 accountId 时仅删除该账户（保留其它账户） */
export async function deleteMailConfig(
  accountIdOrDeps?: string | MailApiDeps,
  depsArg?: MailApiDeps
): Promise<{ removed: number; remaining: number }> {
  const deps =
    typeof accountIdOrDeps === 'string' || accountIdOrDeps === undefined
      ? (depsArg ?? defaultDeps)
      : accountIdOrDeps;
  const accountId =
    typeof accountIdOrDeps === 'string' ? accountIdOrDeps : undefined;
  const normalizedAccountId =
    typeof accountId === 'string' && accountId.trim()
      ? accountId.trim()
      : undefined;
  if (normalizedAccountId) {
    const emailTool = deps.createEmailTool();
    const config = await emailTool.configService.load();
    const target = config.accounts.find(
      (account) =>
        account.id === normalizedAccountId ||
        account.user === normalizedAccountId
    );
    if (target) {
      const remaining = config.accounts.filter(
        (account) => account.id !== target.id && account.user !== target.user
      );
      if (remaining.length > 0) {
        await emailTool.configService.save({ accounts: remaining });
        return { removed: 1, remaining: remaining.length };
      }
    } else {
      return { removed: 0, remaining: config.accounts.length };
    }
  }
  const officeDir = path.join(deps.officeHome(), 'office');
  const configPath = path.join(officeDir, 'config', 'email.json');
  const sentPath = path.join(officeDir, 'sent.json');
  if (fs.existsSync(configPath)) fs.unlinkSync(configPath);
  if (fs.existsSync(sentPath)) fs.unlinkSync(sentPath);
  return { removed: normalizedAccountId ? 1 : 0, remaining: 0 };
}

export type SendMailApiResult =
  | { ok: true; result: EmailSendResult }
  | { ok: false; reason: 'missing-fields'; message: string };

/**
 * 用户面发送邮件：校验必填 → 发送 → 记录已发送（记录失败仅记日志，不误报发送失败）
 */
export async function sendMailFromApi(
  body: Record<string, unknown>,
  deps: MailApiDeps = defaultDeps
): Promise<SendMailApiResult> {
  const toValue = body['to'];
  const toList =
    typeof toValue === 'string'
      ? toValue
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
      : Array.isArray(toValue)
        ? toValue.map((item) => String(item).trim()).filter(Boolean)
        : [];
  const subjectValue =
    body['subject'] === undefined || body['subject'] === null
      ? ''
      : String(body['subject']);
  const bodyValue =
    body['body'] === undefined || body['body'] === null
      ? ''
      : String(body['body']);
  if (toList.length === 0 || !subjectValue.trim() || !bodyValue.trim()) {
    return {
      ok: false,
      reason: 'missing-fields',
      message: '收件人、主题、正文不能为空',
    };
  }

  const emailTool = deps.createEmailTool();
  await emailTool.configService.load();

  const ccRaw = body['cc'];
  const ccList = Array.isArray(ccRaw)
    ? ccRaw.map((item) => String(item).trim()).filter(Boolean)
    : typeof ccRaw === 'string'
      ? ccRaw
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
      : [];
  const htmlBody =
    typeof body['htmlBody'] === 'string' && body['htmlBody'].trim()
      ? body['htmlBody']
      : undefined;
  const accountId =
    typeof body['accountId'] === 'string' && body['accountId'].trim()
      ? body['accountId'].trim()
      : undefined;

  const result = await emailTool.send({
    to: toList,
    subject: subjectValue,
    body: bodyValue,
    attachments: body['attachments'] as EmailSendArgs['attachments'],
    ...(ccList.length > 0 ? { cc: ccList } : {}),
    ...(htmlBody ? { htmlBody } : {}),
    ...(accountId ? { accountId } : {}),
  });

  // G-8：写入失败仅记日志，不返回 500——否则已发出邮件被误报失败，用户重试导致重复发送
  try {
    deps.recordSentMail({
      to: String(toValue),
      subject: subjectValue,
      messageId: result.messageId,
    });
  } catch (recordErr) {
    logger.warn('已发送记录写入失败', { error: String(recordErr) });
  }

  return { ok: true, result };
}

/** 标记邮件已读/未读 */
export async function markMailReadByUid(
  uid: number,
  read: boolean,
  deps: MailApiDeps = defaultDeps
): Promise<void> {
  const emailTool = deps.createEmailTool();
  await emailTool.configService.load();
  await emailTool.reader.markRead(uid, read);
}

/** 搜索邮件 */
export async function searchMail(
  query: string,
  limit: number,
  deps: MailApiDeps = defaultDeps
): Promise<unknown[]> {
  const emailTool = deps.createEmailTool();
  await emailTool.configService.load();
  return emailTool.search(query, normalizeMailLimit(limit));
}

/** 删除邮件（IMAP：优先移动到 Trash，否则打 \Deleted 标记） */
export async function deleteMailByUid(
  uid: number,
  deps: MailApiDeps = defaultDeps
): Promise<void> {
  const emailTool = deps.createEmailTool();
  await emailTool.configService.load();
  await emailTool.reader.deleteMessage(uid);
}

/** issue #682：读取单封邮件完整正文与附件元数据 */
export async function getMailDetail(
  uid: number,
  deps: MailApiDeps = defaultDeps
): Promise<unknown> {
  if (!Number.isInteger(uid) || uid <= 0) {
    throw new Error('MAIL_READ_FAILED: 无效的邮件 uid');
  }
  const emailTool = deps.createEmailTool();
  await emailTool.configService.load();
  if (typeof emailTool.reader.detail !== 'function') {
    throw new Error('MAIL_READ_FAILED: 当前邮件读取器不支持详情读取');
  }
  return emailTool.reader.detail(uid);
}

/** issue #682：按需下载指定附件（限定当前配置账户与 INBOX） */
export async function downloadMailAttachment(
  uid: number,
  part: string,
  deps: MailApiDeps = defaultDeps
): Promise<{ filename: string; contentType?: string; buffer: Buffer }> {
  if (!Number.isInteger(uid) || uid <= 0) {
    throw new Error('MAIL_READ_FAILED: 无效的邮件 uid');
  }
  if (typeof part !== 'string' || !/^[0-9]+(?:\.[0-9]+)*$/.test(part)) {
    throw new Error('MAIL_READ_FAILED: 无效的附件 part');
  }
  const emailTool = deps.createEmailTool();
  await emailTool.configService.load();
  if (typeof emailTool.reader.downloadAttachment !== 'function') {
    throw new Error('MAIL_READ_FAILED: 当前邮件读取器不支持附件下载');
  }
  return emailTool.reader.downloadAttachment(uid, part);
}

/** 手动刷新收件箱，返回拉取数量 */
export async function refreshMailInbox(
  deps: MailApiDeps = defaultDeps
): Promise<number> {
  const emailTool = deps.createEmailTool();
  await emailTool.configService.load();
  const mails = await emailTool.inbox(20);
  return mails.length;
}

/** 读取收件箱 */
export async function listMailInbox(
  limit: number,
  deps: MailApiDeps = defaultDeps
): Promise<unknown[]> {
  const emailTool = deps.createEmailTool();
  await emailTool.configService.load();
  return emailTool.inbox(normalizeMailLimit(limit));
}

/** 已发送邮件列表（补充与 MailItem 对齐的 from/date 展示字段，保留原 to/sentAt） */
export async function listSentMails(
  deps: MailApiDeps = defaultDeps,
  limit?: number
): Promise<Array<SentMailEntry & { from: string; date: string }>> {
  const entries = deps.getSentMails().map((entry) => ({
    ...entry,
    from: entry.to,
    date: entry.sentAt,
  }));
  if (limit === undefined) return entries;
  return entries.slice(0, normalizeMailLimit(limit));
}
