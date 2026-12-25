import type { LiriEvent } from '../types/events';
import { tokenizeSessionText } from './SessionEventSearchIndex';
import { makeEventRevision } from './SessionObservation';

export interface SessionEventLogSearchHit {
  seq: number;
  type: string;
  time: number;
  role?: string;
  toolName?: string;
  /** 命中事件归属消息 id（若载荷带 messageId；供客户端定位跳转） */
  messageId?: string;
  snippet: string;
  score: number;
}

export interface SessionEventLogSearchOptions {
  types?: readonly string[];
  kinds?: readonly ('message' | 'tool')[];
  limit?: number;
  cursor?: string;
}

export interface SessionEventLogSearchResult {
  hits: SessionEventLogSearchHit[];
  total: number;
  nextCursor?: string;
  eventRevision: string;
}

export interface SessionEventLogSearchIndexSnapshot {
  version: 1;
  eventRevision: string;
  documents: Array<{
    seq: number;
    type: string;
    time: number;
    role?: string;
    toolName?: string;
    messageId?: string;
    content: string;
    snippet: string;
    tokens: Record<string, number>;
  }>;
}

interface IndexedEventDoc {
  seq: number;
  type: string;
  time: number;
  role?: string;
  toolName?: string;
  messageId?: string;
  content: string;
  snippet: string;
  tokens: Map<string, number>;
}

function clip(text: string, max = 160): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized.length > max
    ? `${normalized.slice(0, max)}…`
    : normalized;
}

function encodeCursor(cursor: { score: number; seq: number }): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeCursor(raw: string): { score: number; seq: number } | null {
  try {
    const parsed = JSON.parse(
      Buffer.from(raw, 'base64url').toString('utf8')
    ) as { score?: unknown; seq?: unknown };
    if (
      typeof parsed.score !== 'number' ||
      typeof parsed.seq !== 'number' ||
      !Number.isFinite(parsed.score) ||
      !Number.isFinite(parsed.seq)
    ) {
      return null;
    }
    return { score: parsed.score, seq: parsed.seq };
  } catch {
    // @ignore-catch — 非法 cursor 按无 cursor 处理
    return null;
  }
}

function extractDoc(
  event: LiriEvent
): {
  kind: 'message' | 'tool';
  content: string;
  role?: string;
  toolName?: string;
  messageId?: string;
} | null {
  const data = (event.data ?? {}) as Record<string, unknown>;
  const messageId =
    typeof data.messageId === 'string' && data.messageId.length > 0
      ? data.messageId
      : undefined;
  if (event.type === 'user/message') {
    return {
      kind: 'message',
      role: 'user',
      ...(messageId ? { messageId } : {}),
      content: typeof data.content === 'string' ? data.content : '',
    };
  }
  if (
    event.type === 'assistant/text' ||
    event.type === 'assistant/text-batch'
  ) {
    return {
      kind: 'message',
      role: 'assistant',
      ...(messageId ? { messageId } : {}),
      content: typeof data.content === 'string' ? data.content : '',
    };
  }
  if (event.type === 'assistant/tool_call') {
    const name = typeof data.name === 'string' ? data.name : '';
    let argsText = '';
    try {
      argsText = JSON.stringify(data.args ?? {});
    } catch {
      // @ignore-catch — 参数不可序列化时退化为空串
      argsText = '';
    }
    return {
      kind: 'tool',
      role: 'assistant',
      toolName: name,
      ...(messageId ? { messageId } : {}),
      content: `${name} ${argsText}`,
    };
  }
  if (event.type === 'tool/result') {
    const name = typeof data.toolName === 'string' ? data.toolName : '';
    return {
      kind: 'tool',
      role: 'tool',
      ...(name ? { toolName: name } : {}),
      ...(messageId ? { messageId } : {}),
      content: typeof data.result === 'string' ? data.result : '',
    };
  }
  // 注入上下文/系统事件不进入默认检索面
  return null;
}

export class SessionEventLogSearchIndex {
  private documents: IndexedEventDoc[] = [];
  private eventRevision: string;

  constructor(
    private readonly events: readonly LiriEvent[],
    generation = 1
  ) {
    const lastSeq = events.length > 0 ? events[events.length - 1].seq : 0;
    this.eventRevision = makeEventRevision(
      generation,
      lastSeq,
      events.length
    );
    this.build();
  }

  /** 持久化快照（仅派生索引数据，可校验/可重建） */
  toSnapshot(): SessionEventLogSearchIndexSnapshot {
    return {
      version: 1,
      eventRevision: this.eventRevision,
      documents: this.documents.map((doc) => ({
        seq: doc.seq,
        type: doc.type,
        time: doc.time,
        ...(doc.role ? { role: doc.role } : {}),
        ...(doc.toolName ? { toolName: doc.toolName } : {}),
        ...(doc.messageId ? { messageId: doc.messageId } : {}),
        content: doc.content,
        snippet: doc.snippet,
        tokens: Object.fromEntries(doc.tokens),
      })),
    };
  }

  static fromSnapshot(
    snapshot: unknown,
    generation = 1
  ): SessionEventLogSearchIndex | null {
    if (!snapshot || typeof snapshot !== 'object') return null;
    const raw = snapshot as Partial<SessionEventLogSearchIndexSnapshot>;
    if (raw.version !== 1 || !Array.isArray(raw.documents)) return null;
    if (typeof raw.eventRevision !== 'string') return null;
    const docs: IndexedEventDoc[] = [];
    for (const item of raw.documents) {
      if (
        !item ||
        typeof item !== 'object' ||
        typeof item.seq !== 'number' ||
        typeof item.type !== 'string' ||
        typeof item.time !== 'number' ||
        typeof item.content !== 'string' ||
        typeof item.snippet !== 'string' ||
        !item.tokens ||
        typeof item.tokens !== 'object'
      ) {
        return null;
      }
      const tokens = new Map<string, number>();
      for (const [token, count] of Object.entries(item.tokens)) {
        if (typeof count !== 'number' || !Number.isFinite(count)) return null;
        tokens.set(token, count);
      }
      docs.push({
        seq: item.seq,
        type: item.type,
        time: item.time,
        ...(typeof item.role === 'string' ? { role: item.role } : {}),
        ...(typeof item.toolName === 'string'
          ? { toolName: item.toolName }
          : {}),
        ...(typeof item.messageId === 'string'
          ? { messageId: item.messageId }
          : {}),
        content: item.content,
        snippet: item.snippet,
        tokens,
      });
    }
    const index = new SessionEventLogSearchIndex([], generation);
    index.documents = docs;
    index.eventRevision = raw.eventRevision;
    return index;
  }

  private build(): void {
    const docs: IndexedEventDoc[] = [];
    for (const event of this.events) {
      const extracted = extractDoc(event);
      if (!extracted) continue;
      const tokens = new Map<string, number>();
      for (const token of tokenizeSessionText(extracted.content)) {
        tokens.set(token, (tokens.get(token) ?? 0) + 1);
      }
      docs.push({
        seq: event.seq,
        type: event.type,
        time: event.time,
        role: extracted.role,
        toolName: extracted.toolName,
        ...(extracted.messageId ? { messageId: extracted.messageId } : {}),
        content: extracted.content,
        snippet: clip(extracted.content),
        tokens,
      });
    }
    this.documents = docs;
  }

  searchEvents(
    query: string,
    options: SessionEventLogSearchOptions = {}
  ): SessionEventLogSearchResult {
    const queryTokens = [...new Set(tokenizeSessionText(query))];
    if (queryTokens.length === 0) {
      return { hits: [], total: 0, eventRevision: this.eventRevision };
    }
    const allowedTypes = options.types ? new Set(options.types) : null;
    const allowedKinds = options.kinds ? new Set(options.kinds) : null;
    const matched: SessionEventLogSearchHit[] = [];
    for (const doc of this.documents) {
      if (allowedTypes && !allowedTypes.has(doc.type)) continue;
      if (allowedKinds && !allowedKinds.has(doc.type.startsWith('tool/') || doc.type === 'assistant/tool_call' ? 'tool' : 'message')) {
        continue;
      }
      let score = 0;
      let allTokens = true;
      for (const token of queryTokens) {
        const count = doc.tokens.get(token) ?? 0;
        if (count === 0) {
          allTokens = false;
          break;
        }
        score += count;
      }
      if (!allTokens) continue;
      matched.push({
        seq: doc.seq,
        type: doc.type,
        time: doc.time,
        ...(doc.role ? { role: doc.role } : {}),
        ...(doc.toolName ? { toolName: doc.toolName } : {}),
        ...(doc.messageId ? { messageId: doc.messageId } : {}),
        snippet: doc.snippet,
        score,
      });
    }
    matched.sort(
      (a, b) =>
        b.score - a.score || a.seq - b.seq || a.type.localeCompare(b.type)
    );
    const cursor = options.cursor ? decodeCursor(options.cursor) : null;
    const remaining = cursor
      ? matched.filter(
          (hit) =>
            hit.score < cursor.score ||
            (hit.score === cursor.score && hit.seq > cursor.seq)
        )
      : matched;
    const limit = Math.max(
      1,
      Math.min(options.limit ?? 20, options.limit === 100 ? 100 : 100)
    );
    const hits = remaining.slice(0, limit);
    const hasMore = remaining.length > hits.length;
    const last = hits[hits.length - 1];
    return {
      hits,
      total: matched.length,
      ...(hasMore && last
        ? { nextCursor: encodeCursor({ score: last.score, seq: last.seq }) }
        : {}),
      eventRevision: this.eventRevision,
    };
  }
}
