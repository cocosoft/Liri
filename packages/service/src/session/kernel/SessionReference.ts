import { redactTranscriptText } from './SessionTranscriptExport';

export const SESSION_REFERENCE_SCHEME = 'liri-session:' as const;

export interface SessionReferenceInput {
  sessionId: string;
  label?: string;
}

export interface ParsedSessionReference {
  sessionId: string;
  label: string;
}

export interface ParsedSessionReferenceText {
  text: string;
  references: ParsedSessionReference[];
}

function invalidUri(uri: string, cause?: unknown): Error {
  return new Error(`invalid session reference URI ${JSON.stringify(uri)}`, {
    cause,
  });
}

/** 2026-12-25：canonical 会话引用 URI（base64url(JSON(sessionId))，与 DSH 同构） */
export function encodeSessionReferenceUri(sessionId: string): string {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new Error('session reference sessionId must be a non-empty string');
  }
  return `${SESSION_REFERENCE_SCHEME}${Buffer.from(
    JSON.stringify(sessionId),
    'utf8'
  ).toString('base64url')}`;
}

export function decodeSessionReferenceUri(uri: string): string {
  if (!uri.startsWith(SESSION_REFERENCE_SCHEME)) throw invalidUri(uri);
  const payload = uri.slice(SESSION_REFERENCE_SCHEME.length);
  if (!/^[A-Za-z0-9_-]+$/.test(payload)) throw invalidUri(uri);
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(payload, 'base64url').toString('utf8')
    );
    if (typeof parsed !== 'string' || parsed.length === 0) {
      throw new TypeError('decoded session id is not a non-empty string');
    }
    if (encodeSessionReferenceUri(parsed) !== uri) {
      throw new TypeError('URI is not canonical');
    }
    return parsed;
  } catch (cause) {
    throw invalidUri(uri, cause);
  }
}

function escapeLabel(label: string): string {
  return label.replace(/([\\\]])/g, '\\$1');
}

function unescapeLabel(label: string): string {
  return label.replace(/\\(.)/g, '$1');
}

export function formatSessionReferenceMention(
  input: SessionReferenceInput
): string {
  const label = input.label ?? input.sessionId;
  const uri = encodeSessionReferenceUri(input.sessionId);
  return `@[${escapeLabel(label)}](${uri})`;
}

export interface SessionReferenceContextSource {
  sessionId: string;
  label?: string;
  exists: boolean;
  archived?: boolean;
  messages: ReadonlyArray<{ role: string; content: string }>;
  messageCount?: number;
}

/** 2026-12-25：保守 token 估算（UTF-8 字节 / 3；中文≈1 token/字，英文偏保守上界） */
export function estimateReferenceTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 3);
}

export interface SessionReferenceContextOptions {
  maxMessagesPerSession?: number;
  maxMessageChars?: number;
  maxChars?: number;
  maxTokens?: number;
}

export interface SessionReferenceContextEntry {
  sessionId: string;
  label: string;
  exists: boolean;
  archived: boolean;
  messageCount: number;
  messages: Array<{ role: string; content: string }>;
  truncated: boolean;
}

export interface SessionReferenceContextResult {
  references: SessionReferenceContextEntry[];
  text: string;
  truncated: boolean;
  tokenTruncated: boolean;
  estimatedTokens: number;
  byteLength: number;
  redactedCount: number;
}

/**
 * 2026-12-25：跨会话引用上下文快照（只读、脱敏、预算裁剪）。
 * 缺失会话不造内容；超预算截断并标记 truncated；默认排除 system 角色。
 */
export function buildSessionReferenceContext(
  sources: readonly SessionReferenceContextSource[],
  options: SessionReferenceContextOptions = {}
): SessionReferenceContextResult {
  const maxMessages = Math.max(1, options.maxMessagesPerSession ?? 5);
  const maxMessageChars = Math.max(1, options.maxMessageChars ?? 2000);
  const maxChars = Math.max(1, options.maxChars ?? 20_000);
  const maxTokens = Math.max(1, options.maxTokens ?? 8000);
  let redactedCount = 0;
  let anyTruncated = false;
  const entries: SessionReferenceContextEntry[] = [];
  const blocks: string[] = [];
  for (const source of sources) {
    const label = source.label?.trim() || source.sessionId;
    const visible = source.messages.filter((m) => m.role !== 'system');
    const picked = visible.slice(-maxMessages);
    let entryTruncated = visible.length > picked.length;
    if (entryTruncated) anyTruncated = true;
    const messages: Array<{ role: string; content: string }> = [];
    if (!source.exists) {
      entries.push({
        sessionId: source.sessionId,
        label,
        exists: false,
        archived: false,
        messageCount: 0,
        messages: [],
        truncated: false,
      });
      blocks.push(
        `## Referenced session: ${label} (${source.sessionId})\n[not found]`
      );
      continue;
    }
    const lines: string[] = [
      `## Referenced session: ${label} (${source.sessionId})`,
    ];
    if (source.archived) lines.push('[archived]');
    for (const message of picked) {
      const clipped =
        message.content.length > maxMessageChars
          ? `${message.content.slice(0, maxMessageChars)}…`
          : message.content;
      if (clipped.length < message.content.length) {
        anyTruncated = true;
        entryTruncated = true;
      }
      const redacted = redactTranscriptText(clipped);
      redactedCount += redacted.redactedCount;
      messages.push({ role: message.role, content: redacted.text });
      lines.push('', `### ${message.role}`, '', redacted.text);
    }
    entries.push({
      sessionId: source.sessionId,
      label,
      exists: true,
      archived: source.archived === true,
      messageCount:
        source.messageCount !== undefined
          ? source.messageCount
          : visible.length,
      messages,
      truncated: entryTruncated,
    });
    blocks.push(lines.join('\n'));
  }
  let text = blocks.join('\n\n');
  if (text.length > maxChars) {
    text = `${text.slice(0, Math.max(0, maxChars - 1))}…`;
    anyTruncated = true;
  }
  let tokenTruncated = false;
  if (estimateReferenceTokens(text) > maxTokens) {
    tokenTruncated = true;
    anyTruncated = true;
    let lo = 0;
    let hi = text.length;
    let best = '';
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const candidate = mid >= text.length ? text : `${text.slice(0, mid)}…`;
      if (estimateReferenceTokens(candidate) <= maxTokens) {
        best = candidate;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    text = best || '…';
  }
  return {
    references: entries,
    text,
    truncated: anyTruncated,
    tokenTruncated,
    estimatedTokens: estimateReferenceTokens(text),
    byteLength: Buffer.byteLength(text, 'utf8'),
    redactedCount,
  };
}

/** 解析 Markdown mention 与裸 canonical URI；返回可读文本与按出现顺序的结构化引用 */
export function parseSessionReferenceText(
  text: string
): ParsedSessionReferenceText {
  const references: ParsedSessionReference[] = [];
  const pattern =
    /@\[((?:\\.|[^\\\]])*)\]\((liri-session:[^\s)]*)\)|(liri-session:[A-Za-z0-9_-]+)/gu;
  const rendered = text.replace(
    pattern,
    (
      _match: string,
      rawLabel: string | undefined,
      markdownUri: string | undefined,
      bareUri: string | undefined
    ) => {
      const uri = markdownUri ?? bareUri;
      if (uri === undefined) throw invalidUri('(missing)');
      const sessionId = decodeSessionReferenceUri(uri);
      const label =
        rawLabel === undefined ? sessionId : unescapeLabel(rawLabel);
      references.push({ sessionId, label });
      return `@${label}`;
    }
  );
  return { text: rendered, references };
}
