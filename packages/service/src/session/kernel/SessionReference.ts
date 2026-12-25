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

export function formatSessionReferenceMention(input: SessionReferenceInput): string {
  const label = input.label ?? input.sessionId;
  const uri = encodeSessionReferenceUri(input.sessionId);
  return `@[${escapeLabel(label)}](${uri})`;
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
