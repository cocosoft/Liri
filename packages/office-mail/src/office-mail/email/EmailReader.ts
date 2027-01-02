/**
 * IMAP 邮件读取器
 * 基于 imapflow，支持 OAuth2
 * MAIL_IMAP flag 控制
 */

import { getLogger } from '@openliri/infra/monitoring';
import { EmailConfigService } from './EmailConfigService';
import { assertKeyFingerprint, resolvePlainPassword } from './crypto';
import { buildImapClientConfig } from './imapConfig';
import { MailError } from '../mail/MailError';

const logger = getLogger('mail:email');

/** 邮件摘要 */
export interface EmailSummary {
  uid: number;
  folder: string;
  messageId: string;
  subject: string;
  fromAddr: string;
  /** G-5：兼容前端 MailItem.from（前端读取 from 字段） */
  from: string;
  date: string;
  /** 正文纯文本（无正文时回退主题）——修复"邮件正文仍显示主题"问题 */
  snippet: string;
}

/** issue #682：邮件附件元数据（不含附件内容） */
export interface EmailAttachmentMeta {
  filename: string;
  contentType?: string;
  sizeBytes?: number;
  /** IMAP bodyStructure part 路径（下载附件时使用） */
  part: string;
}

/** issue #682：邮件详情（完整纯文本正文 + 附件元数据） */
export interface EmailDetail extends EmailSummary {
  body: string;
  attachments: EmailAttachmentMeta[];
}

/** 从 bodyStructure 递归收集附件元数据 */
function collectAttachments(
  node: unknown,
  fallbackIndex = 1
): EmailAttachmentMeta[] {
  if (!node || typeof node !== 'object') return [];
  const n = node as {
    part?: string;
    type?: string;
    subtype?: string;
    size?: number | string;
    disposition?: string;
    dispositionParameters?: Record<string, string>;
    parameters?: Record<string, string>;
    childNodes?: unknown[];
  };
  const result: EmailAttachmentMeta[] = [];
  const disposition = String(n.disposition || '').toLowerCase();
  const filenameRaw =
    n.dispositionParameters?.filename ||
    n.parameters?.name ||
    n.dispositionParameters?.name;
  const isAttachment = disposition === 'attachment' || Boolean(filenameRaw);
  if (isAttachment && n.part) {
    const filename =
      typeof filenameRaw === 'string' && filenameRaw.trim()
        ? filenameRaw.trim()
        : `attachment-${fallbackIndex}`;
    const size = Number(n.size);
    const subtype = n.subtype ? `/${n.subtype}` : '';
    result.push({
      filename,
      ...(n.type ? { contentType: `${n.type}${subtype}` } : {}),
      ...(Number.isFinite(size) && size >= 0 ? { sizeBytes: size } : {}),
      part: n.part,
    });
  }
  if (Array.isArray(n.childNodes)) {
    let childIndex = 1;
    for (const child of n.childNodes) {
      result.push(...collectAttachments(child, childIndex++));
    }
  }
  return result;
}

/** 从 fetchOne bodyParts 中提取指定 part 的字节 */
function readPartBuffer(msg: unknown, partPath: string): Buffer | undefined {
  const bodyParts = (msg as { bodyParts?: unknown } | undefined)?.bodyParts;
  const raw =
    bodyParts instanceof Map
      ? bodyParts.get(partPath)
      : bodyParts && typeof bodyParts === 'object'
        ? (bodyParts as Record<string, unknown>)[partPath]
        : undefined;
  if (Buffer.isBuffer(raw)) return raw;
  if (typeof raw === 'string') return Buffer.from(raw, 'utf-8');
  return undefined;
}

/** 生成邮件摘要（正文优先，无正文回退主题，截断 500 字符） */
function buildSnippet(bodyText: string, subject: string): string {
  return (bodyText || subject || '').slice(0, 500);
}

/** 简单 HTML → 纯文本（换行保留，用于 html-only 邮件兜底） */
function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * N-7：递归在 bodyStructure 中定位文本 part（text/plain 优先，text/html 兜底）。
 * 用于 bodyParts 精确拉取，避免 body:true 下载附件等全量 MIME 造成性能回归。
 * 返回 part 路径与类型标记（html part 需转纯文本）。
 */
function findTextPart(
  node: unknown
): { path: string; isHtml: boolean } | undefined {
  if (!node || typeof node !== 'object') return undefined;
  const n = node as { type?: string; part?: string; childNodes?: unknown[] };

  if (n.type === 'text/plain' && n.part) return { path: n.part, isHtml: false };
  if (Array.isArray(n.childNodes)) {
    for (const child of n.childNodes) {
      const r = findTextPart(child);
      if (r) return r;
    }
  }
  if (n.type === 'text/html' && n.part) return { path: n.part, isHtml: true };
  return undefined;
}

/**
 * N-7：按 part 路径精确拉取单封邮件的正文文本（仅下载 text 部分，不含附件）。
 * html part 拉回后转纯文本；无 text part 或拉取失败返回空串（由 buildSnippet 回退主题）。
 */
async function fetchMailBodyText(
  client: unknown,
  uid: number,
  part: { path: string; isHtml: boolean } | undefined
): Promise<string> {
  if (!part) {
    logger.info('邮件无 text part，snippet 回退主题', { uid });
    return '';
  }
  try {
    // imapflow 第三参数 options.uid 才表示按 UID 拉取（query.uid 只控制响应含 UID）
    const msg = await (client as any).fetchOne(
      uid,
      { bodyParts: [part.path] },
      { uid: true }
    );
    // imapflow@1.7.8 返回 bodyParts: Map<string, Buffer>；兼容普通对象/字符串
    const bodyParts = msg?.bodyParts;
    const raw =
      bodyParts instanceof Map
        ? bodyParts.get(part.path)
        : bodyParts && typeof bodyParts === 'object'
          ? (bodyParts as Record<string, unknown>)[part.path]
          : undefined;
    const text = Buffer.isBuffer(raw)
      ? raw.toString('utf-8')
      : typeof raw === 'string'
        ? raw
        : undefined;
    if (text === undefined) {
      logger.warn('邮件正文 part 返回异常（缺失或非字符串）', {
        uid,
        partPath: part.path,
        rawType: raw === undefined ? 'undefined' : typeof raw,
      });
      return '';
    }
    const plain = part.isHtml ? htmlToText(text) : text;
    logger.info('邮件正文拉取成功', {
      uid,
      partPath: part.path,
      isHtml: part.isHtml,
      rawLength: text.length,
      plainLength: plain.length,
    });
    return plain;
  } catch (err) {
    logger.warn('邮件正文 part 拉取失败', {
      uid,
      partPath: part.path,
      error: String(err),
    });
    return '';
  }
}

/**
 * IMAP 邮件读取器
 */
export class EmailReader {
  private configService: EmailConfigService;
  private readonly imapFlowLoader?: () => Promise<unknown>;

  constructor(
    configService: EmailConfigService,
    imapFlowLoader?: () => Promise<unknown>
  ) {
    this.configService = configService;
    this.imapFlowLoader = imapFlowLoader;
  }

  /**
   * 动态加载 imapflow（可选原生模块）
   * 构建时标记为 external，运行时按需加载；单测可经构造注入 fake。
   */
  private async getImapFlow(): Promise<any> {
    if (this.imapFlowLoader) return this.imapFlowLoader();
    try {
      return await import('imapflow');
    } catch {
      throw new Error('MAIL_MODULE: imapflow 未安装。请运行 bun add imapflow');
    }
  }

  /**
   * 读取收件箱
   */
  async inbox(limit: number = 20): Promise<EmailSummary[]> {
    const accounts = this.configService.getAccounts();
    if (accounts.length === 0) {
      throw new MailError('NOT_CONFIGURED', 'MAIL_AUTH_FAILED: 未配置邮箱账户');
    }

    const account = accounts[0];
    logger.info('IMAP 收件箱读取', { limit });

    const client = await this.getImapFlow().then(
      ({ ImapFlow }) => new ImapFlow(this.buildImapConfig(account))
    );

    try {
      await client.connect();

      // 遗留项 1：空收件箱（exists=0）直接返回，避免 fetch({start:1, end:0}) 无效范围抛错
      const mailbox = await client.mailboxOpen('INBOX');
      logger.info('IMAP INBOX 打开成功', { exists: mailbox.exists });
      if (!mailbox.exists) {
        logger.info('收件箱为空，返回空列表');
        await client.logout();
        return [];
      }

      const messages: EmailSummary[] = [];
      let bodyOkCount = 0;
      let bodyFallbackCount = 0;

      // N-7：不再用 body:true 全量下载（含附件 base64）——改为两遍拉取：
      // 第一遍 envelope+bodyStructure 定位 text part，第二遍 bodyParts 精确拉正文。
      for await (const msg of client.fetch(
        { start: Math.max(1, mailbox.exists - limit + 1), end: mailbox.exists },
        {
          uid: true,
          envelope: true,
          bodyStructure: true,
          source: false,
        }
      )) {
        const fromAddr = msg.envelope.from?.[0]?.address || '';
        const subject = msg.envelope.subject || '';
        const textPart = findTextPart(msg.bodyStructure);
        logger.info('邮件正文 part 定位', {
          uid: msg.uid,
          subject,
          part: textPart
            ? `${textPart.path}(${textPart.isHtml ? 'html' : 'plain'})`
            : null,
        });
        const bodyText = await fetchMailBodyText(client, msg.uid, textPart);
        if (bodyText) {
          bodyOkCount++;
        } else {
          bodyFallbackCount++;
        }
        messages.push({
          uid: msg.uid,
          folder: 'INBOX',
          messageId: msg.envelope.messageId || '',
          subject,
          fromAddr,
          from: fromAddr,
          date: msg.envelope.date?.toISOString() || '',
          snippet: buildSnippet(bodyText, subject),
        });
      }

      logger.info('IMAP 收件箱读取完成', {
        total: messages.length,
        bodyOkCount,
        bodyFallbackCount,
      });
      // 统一最新在前（与已发送列表/常见邮件列表一致）；fetch 升序 yields 旧→新
      messages.reverse();
      await client.logout();
      return messages;
    } catch (error) {
      // G-4/D-7：读取失败用正确的读取错误码（原误用 MAIL_SEND_FAILED）
      logger.warn('IMAP 收件箱读取失败', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw new Error(
        `MAIL_READ_FAILED: IMAP 读取失败 - ${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      // G-4：无论成功失败都确保连接被关闭，防止连接泄漏
      try {
        client.close();
      } catch {
        // @ignore-catch — 关闭收件箱连接失败不影响读取结果
      }
    }
  }

  /**
   * 搜索邮件
   * BUG-6：基于 imapflow SEARCH 实现，支持 TEXT 全文搜索
   */
  async search(query: string, limit: number = 20): Promise<EmailSummary[]> {
    logger.info('IMAP 邮件搜索', { query, limit });
    const accounts = this.configService.getAccounts();
    if (accounts.length === 0) {
      throw new MailError('NOT_CONFIGURED', 'MAIL_AUTH_FAILED: 未配置邮箱账户');
    }
    if (!query) return [];

    const account = accounts[0];
    const client = await this.getImapFlow().then(
      ({ ImapFlow }) => new ImapFlow(this.buildImapConfig(account))
    );

    try {
      await client.connect();
      const mailbox = await client.mailboxOpen('INBOX');
      logger.info('IMAP 搜索 INBOX 打开成功', {
        query,
        exists: mailbox.exists,
      });

      // 遗留项 1：空收件箱直接返回空结果（避免无效 search range）
      if (!mailbox.exists) {
        logger.info('搜索收件箱为空，返回空结果', { query });
        await client.logout();
        return [];
      }

      // IMAP TEXT 搜索（按主题/正文/发件人匹配），限定最近 limit*10 封提升效率
      const range = {
        start: Math.max(1, mailbox.exists - limit * 10 + 1),
        end: mailbox.exists,
      };
      // imapflow search options 不支持 range，范围须作为 SearchObject.seq 传入
      const searchUids = await client.search(
        { text: query, seq: `${range.start}:${range.end}` },
        { uid: true }
      );
      logger.info('IMAP 搜索命中', {
        query,
        matched: searchUids.length,
        capped: Math.min(searchUids.length, limit),
      });

      const messages: EmailSummary[] = [];
      let bodyOkCount = 0;
      let bodyFallbackCount = 0;
      if (searchUids.length > 0) {
        const capped = searchUids.slice(-limit);
        // N-7：bodyStructure 定位 text part 后 bodyParts 精确拉取，避免全量下载附件；
        // capped 为 search 返回的 UID 列表，必须以 options.uid=true 按 UID FETCH
        for await (const msg of client.fetch(
          capped,
          {
            envelope: true,
            bodyStructure: true,
            source: false,
          },
          { uid: true }
        )) {
          const fromAddr = msg.envelope.from?.[0]?.address || '';
          const subject = msg.envelope.subject || '';
          const textPart = findTextPart(msg.bodyStructure);
          logger.info('搜索邮件正文 part 定位', {
            query,
            uid: msg.uid,
            subject,
            part: textPart
              ? `${textPart.path}(${textPart.isHtml ? 'html' : 'plain'})`
              : null,
          });
          const bodyText = await fetchMailBodyText(client, msg.uid, textPart);
          if (bodyText) {
            bodyOkCount++;
          } else {
            bodyFallbackCount++;
          }
          messages.push({
            uid: msg.uid,
            folder: 'INBOX',
            messageId: msg.envelope.messageId || '',
            subject,
            fromAddr,
            from: fromAddr,
            date: msg.envelope.date?.toISOString() || '',
            snippet: buildSnippet(bodyText, subject),
          });
        }
      }

      logger.info('IMAP 搜索完成', {
        query,
        total: messages.length,
        bodyOkCount,
        bodyFallbackCount,
      });
      messages.reverse();
      await client.logout();
      return messages;
    } catch (error) {
      logger.warn('IMAP 搜索失败', {
        query,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new Error(
        `MAIL_READ_FAILED: IMAP 搜索失败 - ${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      try {
        client.close();
      } catch {
        // @ignore-catch — 关闭搜索连接失败不影响搜索结果
      }
    }
  }

  /**
   * 标记已读/未读
   */
  async markRead(uid: number, read: boolean): Promise<void> {
    const accounts = this.configService.getAccounts();
    if (accounts.length === 0) {
      throw new MailError('NOT_CONFIGURED', '未配置邮箱账户');
    }

    const { ImapFlow } = await this.getImapFlow();
    const client = new ImapFlow(this.buildImapConfig(accounts[0]));

    try {
      await client.connect();
      await client.mailboxOpen('INBOX');
      // N-3：uid 参数必须显式传 { uid: true }——否则 imapflow 按序列号解释，
      // 收件箱有已删除邮件（UID 空洞）时 UID≠序列号，标记/归档作用到错误邮件
      if (read) {
        await client.messageFlagsAdd(`${uid}`, ['\\Seen'], { uid: true });
      } else {
        await client.messageFlagsRemove(`${uid}`, ['\\Seen'], { uid: true });
      }
      logger.info(read ? '邮件已标记已读' : '邮件已标记未读', { uid });
    } finally {
      try {
        await client.logout();
      } catch {
        // @ignore-catch — logout 失败忽略（连接可能已断开）
      }
      try {
        client.close();
      } catch {
        // @ignore-catch — 关闭连接失败不影响标记结果
      }
    }
  }

  /**
   * 删除邮件（IMAP 删除：优先移动到 Trash，否则打 \Deleted 标记；uid 必须显式传 { uid: true }）
   */
  async deleteMessage(uid: number): Promise<void> {
    const accounts = this.configService.getAccounts();
    if (accounts.length === 0) {
      throw new MailError('NOT_CONFIGURED', '未配置邮箱账户');
    }

    const { ImapFlow } = await this.getImapFlow();
    const client = new ImapFlow(this.buildImapConfig(accounts[0]));

    try {
      await client.connect();
      await client.mailboxOpen('INBOX');
      await client.messageDelete(`${uid}`, { uid: true });
      logger.info('邮件已删除', { uid });
    } finally {
      try {
        await client.logout();
      } catch {
        // @ignore-catch — logout 失败忽略（连接可能已断开）
      }
      try {
        client.close();
      } catch {
        // @ignore-catch — 关闭连接失败不影响删除结果
      }
    }
  }

  /** issue #682：按需读取单封邮件完整正文与附件元数据（仅文本 part，不下载附件） */
  async detail(uid: number): Promise<EmailDetail> {
    if (!Number.isInteger(uid) || uid <= 0) {
      throw new MailError('INVALID_UID', '无效的邮件 uid');
    }
    const accounts = this.configService.getAccounts();
    if (accounts.length === 0) {
      throw new MailError('NOT_CONFIGURED', 'MAIL_AUTH_FAILED: 未配置邮箱账户');
    }
    const client = await this.getImapFlow().then(
      ({ ImapFlow }) => new ImapFlow(this.buildImapConfig(accounts[0]))
    );
    try {
      await client.connect();
      await client.mailboxOpen('INBOX');
      const meta = (await (client as any).fetchOne(
        uid,
        { envelope: true, bodyStructure: true },
        { uid: true }
      )) as {
        envelope?: {
          from?: Array<{ address?: string }>;
          subject?: string;
          messageId?: string;
          date?: Date;
        };
        bodyStructure?: unknown;
      } | null;
      if (!meta) {
        throw new MailError('INVALID_UID', '邮件不存在');
      }
      const fromAddr = meta.envelope?.from?.[0]?.address || '';
      const subject = meta.envelope?.subject || '';
      const textPart = findTextPart(meta.bodyStructure);
      const bodyText = await fetchMailBodyText(client, uid, textPart);
      const attachments = collectAttachments(meta.bodyStructure);
      return {
        uid,
        folder: 'INBOX',
        messageId: meta.envelope?.messageId || '',
        subject,
        fromAddr,
        from: fromAddr,
        date: meta.envelope?.date?.toISOString() || '',
        snippet: buildSnippet(bodyText, subject),
        body: bodyText || subject,
        attachments,
      };
    } catch (error) {
      if (error instanceof MailError) throw error;
      logger.warn('IMAP 邮件详情读取失败', {
        uid,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new Error(
        `MAIL_READ_FAILED: IMAP 详情读取失败 - ${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      try {
        await client.logout();
      } catch {
        // @ignore-catch — logout 失败忽略（详情结果已确定）
      }
      try {
        client.close();
      } catch {
        // @ignore-catch — 关闭连接失败不影响详情读取
      }
    }
  }

  /** issue #682：按需下载单封邮件的单个附件 */
  async downloadAttachment(
    uid: number,
    part: string
  ): Promise<{ filename: string; contentType?: string; buffer: Buffer }> {
    if (!Number.isInteger(uid) || uid <= 0) {
      throw new MailError('INVALID_UID', '无效的邮件 uid');
    }
    if (typeof part !== 'string' || !/^[0-9]+(?:\.[0-9]+)*$/.test(part)) {
      throw new MailError('INVALID_ATTACHMENT', '无效的附件 part');
    }
    const accounts = this.configService.getAccounts();
    if (accounts.length === 0) {
      throw new MailError('NOT_CONFIGURED', 'MAIL_AUTH_FAILED: 未配置邮箱账户');
    }
    const client = await this.getImapFlow().then(
      ({ ImapFlow }) => new ImapFlow(this.buildImapConfig(accounts[0]))
    );
    try {
      await client.connect();
      await client.mailboxOpen('INBOX');
      const meta = (await (client as any).fetchOne(
        uid,
        { bodyStructure: true },
        { uid: true }
      )) as { bodyStructure?: unknown } | null;
      if (!meta) {
        throw new MailError('INVALID_UID', '邮件不存在');
      }
      const attachments = collectAttachments(meta.bodyStructure);
      const attachment = attachments.find((item) => item.part === part);
      if (!attachment) {
        throw new MailError('INVALID_ATTACHMENT', '附件不存在');
      }
      const msg = await (client as any).fetchOne(
        uid,
        { bodyParts: [part] },
        { uid: true }
      );
      const buffer = readPartBuffer(msg, part);
      if (!buffer) {
        throw new MailError('INVALID_ATTACHMENT', '附件内容不存在');
      }
      return {
        filename: attachment.filename,
        ...(attachment.contentType
          ? { contentType: attachment.contentType }
          : {}),
        buffer,
      };
    } catch (error) {
      if (error instanceof MailError) throw error;
      logger.warn('IMAP 附件下载失败', {
        uid,
        part,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new Error(
        `MAIL_READ_FAILED: 附件下载失败 - ${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      try {
        await client.logout();
      } catch {
        // @ignore-catch — logout 失败忽略（附件结果已确定）
      }
      try {
        client.close();
      } catch {
        // @ignore-catch — 关闭连接失败不影响附件下载
      }
    }
  }

  /**
   * 构建 IMAP 连接配置
   */
  private buildImapConfig(account: any): Record<string, any> {
    assertKeyFingerprint(account);
    // N-8/143 STARTTLS 规则统一收敛到 buildImapClientConfig（与 testConnection 共用）
    return buildImapClientConfig(
      account,
      // BUG-2：存储的是密文，认证前必须解密为明文
      resolvePlainPassword(account.pass)
    );
  }
}
