/**
 * B2-1：邮件入站 IMAP 最小客户端（内置 net/tls 自实现，不引入第三方依赖）
 *
 * ADR-005：选型 = 内置 `node:net` / `node:tls`（与 EmailChannel 自研 SMTP 一致；仓库无 imapflow/nodemailer）。
 * 能力边界（如实）：
 *   - 支持明文、TLS 直连、显式 STARTTLS 升级（`starttls: true`）与 IMAP OAuth2（XOAUTH2）；
 *   - 不支持 IDLE/推送；
 *   - 仅拉取 INBOX 全量（或 limit 最后 N 封）并解析头部/线程字段 + 正文原文；
 *   - 发送侧仍由 EmailChannel SMTP 负责；本模块只提供收件读取与入站去重/线程关联工具。
 */
import { Socket, connect as tcpConnect } from 'node:net';
import { connect as tlsConnect, TLSSocket } from 'node:tls';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';

export type ImapAuthMethod = 'login' | 'oauth2';

export interface ImapConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  /** LOGIN 密码（`authMethod='oauth2'` 时可留空） */
  pass?: string;
  /** 认证方式（默认 login；oauth2 ⇒ AUTH XOAUTH2 + accessToken） */
  authMethod?: ImapAuthMethod;
  /** OAuth2 访问令牌（`authMethod='oauth2'` 时必填） */
  accessToken?: string;
  mailbox?: string;
  timeoutMs?: number;
  limit?: number;
  /** B2 后续项：明文连接后显式 STARTTLS 升级（`secure: true` 时忽略） */
  starttls?: boolean;
  /** TLS 证书校验（默认 true；仅测试/自签环境可显式关闭） */
  rejectUnauthorized?: boolean;
}

/** 可注入的 TLS 升级实现（单测用于本地桩验证协议顺序，生产走默认 tls.connect） */
export type ImapSocketUpgrader = (
  socket: Socket | TLSSocket,
  host: string,
  timeoutMs: number,
  rejectUnauthorized: boolean
) => Promise<TLSSocket>;

export interface ImapFetchDeps {
  upgradeToTls?: ImapSocketUpgrader;
}

async function defaultUpgradeToTls(
  socket: Socket | TLSSocket,
  host: string,
  timeoutMs: number,
  rejectUnauthorized: boolean
): Promise<TLSSocket> {
  return new Promise<TLSSocket>((resolve, reject) => {
    const tlsSocket = tlsConnect({
      socket,
      servername: host,
      rejectUnauthorized,
    });
    const timer = setTimeout(() => {
      tlsSocket.destroy();
      reject(
        new AppError(
          `IMAP STARTTLS 握手超时（${timeoutMs}ms）`,
          ErrorCategory.NETWORK,
          ErrorSeverity.HIGH,
          'IMAP_TIMEOUT'
        )
      );
    }, timeoutMs);
    tlsSocket.once('secureConnect', () => {
      clearTimeout(timer);
      resolve(tlsSocket);
    });
    tlsSocket.once(`error`, (error: Error) => {
      clearTimeout(timer);
      reject(
        new AppError(
          `IMAP STARTTLS 握手失败: ${error.message}`,
          ErrorCategory.NETWORK,
          ErrorSeverity.HIGH,
          'IMAP_STARTTLS_FAILED'
        )
      );
    });
  });
}

export interface ImapMessage {
  uid: string;
  messageId: string;
  inReplyTo?: string;
  references: string[];
  from: string;
  to: string;
  subject: string;
  date?: string;
  body: string;
}

function quoteImapString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function normalizeMessageId(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith('<') || trimmed.length === 0
    ? trimmed
    : `<${trimmed}>`;
}

/** 解析原始邮件（头部 + 正文）为 ImapMessage 核心字段（不依赖第三方 MIME 库） */
export function parseRawImapMessage(raw: string, uid = ''): ImapMessage {
  const normalized = raw.replace(/\r\n/g, '\n');
  const sep = normalized.indexOf('\n\n');
  const headerBlock = sep >= 0 ? normalized.slice(0, sep) : normalized;
  const body = sep >= 0 ? normalized.slice(sep + 2) : '';
  const headers = new Map<string, string>();
  let currentKey = '';
  for (const line of headerBlock.split('\n')) {
    if (/^[ \t]/.test(line) && currentKey) {
      headers.set(
        currentKey,
        `${headers.get(currentKey) ?? ''} ${line.trim()}`
      );
      continue;
    }
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    currentKey = line.slice(0, idx).trim().toLowerCase();
    headers.set(currentKey, line.slice(idx + 1).trim());
  }

  const messageIdRaw = headers.get('message-id') ?? '';
  const messageId = normalizeMessageId(messageIdRaw);
  const inReplyToRaw = headers.get('in-reply-to')?.trim();
  const refsRaw = headers.get('references') ?? '';
  const references = refsRaw
    .split(/\s+/)
    .map((item) => item.trim())
    .filter(Boolean)
    .map(normalizeMessageId);

  return {
    uid,
    messageId,
    ...(inReplyToRaw ? { inReplyTo: normalizeMessageId(inReplyToRaw) } : {}),
    references,
    from: headers.get('from') ?? '',
    to: headers.get('to') ?? '',
    subject: headers.get('subject') ?? '',
    ...(headers.get('date') ? { date: headers.get('date') } : {}),
    body: body.trim(),
  };
}

/** 入站幂等去重：按 Message-ID（缺失时按 uid 兜底）保留首封 */
export function dedupeImapMessages(messages: ImapMessage[]): ImapMessage[] {
  const seen = new Set<string>();
  const result: ImapMessage[] = [];
  for (const message of messages) {
    const key = message.messageId || `uid:${message.uid}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(message);
  }
  return result;
}

/** 线程关联：聚合 References + In-Reply-To + 自身 Message-ID（去重、保持出现顺序） */
export function collectThreadReferences(message: ImapMessage): string[] {
  const ordered = [
    ...message.references,
    ...(message.inReplyTo ? [message.inReplyTo] : []),
    ...(message.messageId ? [message.messageId] : []),
  ];
  const seen = new Set<string>();
  return ordered.filter((id) => {
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

interface TaggedResponse {
  ok: boolean;
  text: string;
}

/** 读取到指定 tag 的完整响应（OK/NO/BAD） */
async function readUntilTagged(
  socket: Socket | TLSSocket,
  tag: string,
  timeoutMs: number,
  onContinuation?: () => void
): Promise<TaggedResponse> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let continued = false;
    const timer = setTimeout(() => {
      cleanup();
      reject(
        new AppError(
          `IMAP ${tag} 超时（${timeoutMs}ms）`,
          ErrorCategory.NETWORK,
          ErrorSeverity.HIGH,
          'IMAP_TIMEOUT'
        )
      );
    }, timeoutMs);
    const onData = (chunk: Buffer | string) => {
      buffer += chunk.toString('utf8');
      const tagRe = new RegExp(`(?:^|\\r?\\n)${tag} (OK|NO|BAD)[^\\r\\n]*`);
      const match = buffer.match(tagRe);
      if (match) {
        cleanup();
        resolve({
          ok: match[1] === 'OK',
          text: buffer,
        });
        return;
      }
      // SASL 失败挑战（`+ <base64>`）：客户端回空行后服务端才给最终 tagged NO
      if (
        onContinuation &&
        !continued &&
        /(?:^|\r?\n)\+[^\r\n]*(?:\r?\n|$)/.test(buffer)
      ) {
        continued = true;
        onContinuation();
      }
    };
    const onError = (error: Error) => {
      cleanup();
      reject(
        new AppError(
          `IMAP 连接错误: ${error.message}`,
          ErrorCategory.NETWORK,
          ErrorSeverity.HIGH,
          'IMAP_CONNECTION_ERROR'
        )
      );
    };
    const onClose = () => {
      cleanup();
      reject(
        new AppError(
          'IMAP 连接已关闭',
          ErrorCategory.NETWORK,
          ErrorSeverity.HIGH,
          'IMAP_CONNECTION_CLOSED'
        )
      );
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off(`error`, onError);
      socket.off('close', onClose);
    };
    socket.on('data', onData);
    socket.on(`error`, onError);
    socket.on('close', onClose);
  });
}

/** 从 FETCH 响应文本中提取 `UID n` + `BODY[] {len}` 字面量 */
function parseFetchLiterals(text: string): Array<{ uid: string; raw: string }> {
  const results: Array<{ uid: string; raw: string }> = [];
  const marker = /\* \d+ FETCH \(UID (\d+)[^)]*?BODY\[\] \{(\d+)\}\r?\n/g;
  let match: RegExpExecArray | null;
  while ((match = marker.exec(text)) !== null) {
    const uid = match[1]!;
    const length = Number.parseInt(match[2]!, 10);
    const start = marker.lastIndex;
    const raw = text.slice(start, start + length);
    results.push({ uid, raw });
    marker.lastIndex = start + length;
  }
  return results;
}

/**
 * 连接 IMAP 并按序执行 LOGIN → SELECT → FETCH INBOX
 * @throws AppError（IMAP_CONNECTION_ERROR / IMAP_TIMEOUT / IMAP_COMMAND_FAILED）
 */
export async function fetchImapInbox(
  config: ImapConfig,
  deps: ImapFetchDeps = {}
): Promise<ImapMessage[]> {
  if (!config.host || !config.user) {
    throw new AppError(
      'IMAP 配置缺少 host/user',
      ErrorCategory.CONFIGURATION,
      ErrorSeverity.HIGH,
      'IMAP_CONFIG_INVALID'
    );
  }
  const useOAuth2 = config.authMethod === 'oauth2';
  if (useOAuth2 && !config.accessToken) {
    throw new AppError(
      'IMAP OAuth2 配置缺少 accessToken',
      ErrorCategory.CONFIGURATION,
      ErrorSeverity.HIGH,
      'IMAP_CONFIG_INVALID'
    );
  }
  const timeoutMs = config.timeoutMs ?? 15000;
  const mailbox = config.mailbox ?? 'INBOX';
  let socket: Socket | TLSSocket = config.secure
    ? tlsConnect({
        host: config.host,
        port: config.port,
        servername: config.host,
        rejectUnauthorized: config.rejectUnauthorized ?? true,
      })
    : tcpConnect({ host: config.host, port: config.port });

  const send = (line: string) => {
    socket.write(`${line}\r\n`);
  };
  let tagSeq = 0;
  const nextTag = () => `a${++tagSeq}`;

  try {
    // 等待服务端问候（读到首行即可；随后命令响应由 readUntilTagged 收集）
    await new Promise<void>((resolve, reject) => {
      let greeting = '';
      const timer = setTimeout(() => {
        socket.off('data', onData);
        socket.off(`error`, onError);
        reject(
          new AppError(
            'IMAP 欢迎语超时',
            ErrorCategory.NETWORK,
            ErrorSeverity.HIGH,
            'IMAP_TIMEOUT'
          )
        );
      }, timeoutMs);
      const onError = (error: Error) => {
        clearTimeout(timer);
        socket.off('data', onData);
        socket.off(`error`, onError);
        reject(
          new AppError(
            `IMAP 连接错误: ${error.message}`,
            ErrorCategory.NETWORK,
            ErrorSeverity.HIGH,
            'IMAP_CONNECTION_ERROR'
          )
        );
      };
      const onData = (chunk: Buffer | string) => {
        greeting += chunk.toString('utf8');
        if (greeting.includes('\n')) {
          clearTimeout(timer);
          socket.off('data', onData);
          socket.off(`error`, onError);
          resolve();
        }
      };
      socket.on('data', onData);
      socket.on(`error`, onError);
      socket.once('connect', () => undefined);
    });

    // B2 后续项：显式 STARTTLS 升级（仅明文连接；TLS 直连无需）
    if (config.starttls === true && !config.secure) {
      const starttlsTag = nextTag();
      send(`${starttlsTag} STARTTLS`);
      const upgraded = await readUntilTagged(socket, starttlsTag, timeoutMs);
      if (!upgraded.ok) {
        throw new AppError(
          'IMAP STARTTLS 被服务端拒绝',
          ErrorCategory.NETWORK,
          ErrorSeverity.HIGH,
          'IMAP_STARTTLS_FAILED'
        );
      }
      const upgrade = deps.upgradeToTls ?? defaultUpgradeToTls;
      socket = await upgrade(
        socket,
        config.host,
        timeoutMs,
        config.rejectUnauthorized ?? true
      );
    }

    const authTag = nextTag();
    if (useOAuth2) {
      const sasl = Buffer.from(
        `user=${config.user}\x01auth=Bearer ${config.accessToken}\x01\x01`,
        'utf8'
      ).toString('base64');
      send(`${authTag} AUTH XOAUTH2 ${sasl}`);
    } else {
      send(
        `${authTag} LOGIN ${quoteImapString(config.user)} ${quoteImapString(config.pass ?? '')}`
      );
    }
    const login = await readUntilTagged(socket, authTag, timeoutMs, () => {
      // SASL 失败挑战：回空行让服务端结束认证并返回 tagged NO
      send('');
    });
    if (!login.ok) {
      throw new AppError(
        useOAuth2 ? 'IMAP XOAUTH2 认证失败' : 'IMAP 登录失败',
        ErrorCategory.PERMISSION,
        ErrorSeverity.HIGH,
        'IMAP_LOGIN_FAILED'
      );
    }

    const selectTag = nextTag();
    send(`${selectTag} SELECT ${quoteImapString(mailbox)}`);
    const select = await readUntilTagged(socket, selectTag, timeoutMs);
    if (!select.ok) {
      throw new AppError(
        `IMAP 选择邮箱失败: ${mailbox}`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'IMAP_SELECT_FAILED'
      );
    }

    const fetchTag = nextTag();
    send(`${fetchTag} FETCH 1:* (UID BODY.PEEK[])`);
    const fetch = await readUntilTagged(socket, fetchTag, timeoutMs);
    if (!fetch.ok) {
      throw new AppError(
        'IMAP FETCH 失败',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'IMAP_FETCH_FAILED'
      );
    }

    const logoutTag = nextTag();
    send(`${logoutTag} LOGOUT`);
    try {
      await readUntilTagged(socket, logoutTag, Math.min(timeoutMs, 2000));
    } catch {
      /* @ignore-catch — LOGOUT 响应失败不影响已拉取结果 */
    }

    let messages = parseFetchLiterals(fetch.text).map(({ uid, raw }) =>
      parseRawImapMessage(raw, uid)
    );
    messages = dedupeImapMessages(messages);
    if (typeof config.limit === 'number' && config.limit > 0) {
      messages = messages.slice(-config.limit);
    }
    return messages;
  } finally {
    socket.destroy();
  }
}
