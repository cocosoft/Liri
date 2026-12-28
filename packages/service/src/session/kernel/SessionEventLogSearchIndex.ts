import type { LiriEvent } from '../types/events';
import { SESSION_EVENT_SURFACE } from '../contracts/eventSurface';
import { tokenizeSessionText } from './SessionEventSearchIndex';
import { makeEventRevision } from './SessionObservation';

export type SessionEventSearchSurface = 'current' | 'shadowed' | 'log-only';

export interface SessionEventLogSearchHit {
  seq: number;
  type: string;
  time: number;
  role?: string;
  toolName?: string;
  /** 命中事件归属消息 id（若载荷带 messageId；供客户端定位跳转） */
  messageId?: string;
  /** 2026-12-25：搜索面三态（未压缩消息/tool=current；被压缩区间覆盖=shadowed；log-only 审计事件） */
  surface: SessionEventSearchSurface;
  snippet: string;
  score: number;
}

export interface SessionEventLogSearchOptions {
  types?: readonly string[];
  kinds?: readonly ('message' | 'tool')[];
  /** 显式按 surface 过滤；不传时默认只检索 current+shadowed（保留旧语义，排除 log-only） */
  surfaces?: readonly SessionEventSearchSurface[];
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
  version: 1 | 2;
  eventRevision: string;
  documents: Array<{
    seq: number;
    type: string;
    time: number;
    role?: string;
    toolName?: string;
    messageId?: string;
    surface?: SessionEventSearchSurface;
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
  surface: SessionEventSearchSurface;
  content: string;
  snippet: string;
  tokens: Map<string, number>;
}

interface CompactedRange {
  startSeq: number;
  endSeq: number;
}

function isSearchSurface(value: unknown): value is SessionEventSearchSurface {
  return value === 'current' || value === 'shadowed' || value === 'log-only';
}

function defaultSurfaceForType(type: string): SessionEventSearchSurface {
  const cls = (SESSION_EVENT_SURFACE as Record<string, string>)[type];
  return cls === 'surface' ? 'current' : 'log-only';
}

/**
 * 2026-12-25（对标 DSH session-query surface 三态）：
 * - log-only：不进入消息派生的审计/遥测/控制事件；
 * - shadowed：消息面事件 seq 被任一 context/compaction.compactedRange 覆盖（含端点）；
 * - current：其余消息面事件。
 */
export function classifyEventSearchSurfaces(
  events: readonly LiriEvent[]
): Map<number, SessionEventSearchSurface> {
  const ranges: CompactedRange[] = [];
  for (const event of events) {
    if (event.type !== 'context/compaction') continue;
    const range = (event.data as { compactedRange?: unknown } | undefined)
      ?.compactedRange as Partial<CompactedRange> | undefined;
    if (
      range &&
      typeof range.startSeq === 'number' &&
      typeof range.endSeq === 'number' &&
      Number.isInteger(range.startSeq) &&
      Number.isInteger(range.endSeq) &&
      range.startSeq > 0 &&
      range.endSeq >= range.startSeq
    ) {
      ranges.push({ startSeq: range.startSeq, endSeq: range.endSeq });
    }
  }
  const result = new Map<number, SessionEventSearchSurface>();
  for (const event of events) {
    const base = defaultSurfaceForType(event.type);
    if (base === 'log-only') {
      result.set(event.seq, 'log-only');
      continue;
    }
    const shadowed = ranges.some(
      (r) => event.seq >= r.startSeq && event.seq <= r.endSeq
    );
    result.set(event.seq, shadowed ? 'shadowed' : 'current');
  }
  return result;
}

function extractLogOnlyText(data: Record<string, unknown>): string {
  const keys = [
    'title',
    'message',
    'summary',
    'reason',
    'phase',
    'module',
    'action',
    'error',
    'failureMessage',
    'status',
    'name',
    'command',
    'path',
    'url',
    'query',
    'model',
    'route',
    'outcome',
    'finishReason',
  ];
  const parts: string[] = [];
  for (const key of keys) {
    const value = data[key];
    if (typeof value === 'string' && value.length > 0) parts.push(value);
    else if (typeof value === 'number') parts.push(String(value));
  }
  if (parts.length === 0) {
    try {
      const serialized = JSON.stringify(data);
      return serialized.length > 2000 ? serialized.slice(0, 2000) : serialized;
    } catch {
      // @ignore-catch — 不可序列化事件按空内容建索引
      return '';
    }
  }
  const text = parts.join(' ');
  return text.length > 2000 ? text.slice(0, 2000) : text;
}

function clip(text: string, max = 160): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized.length > max ? `${normalized.slice(0, max)}…` : normalized;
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

function extractDoc(event: LiriEvent): {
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
  // 2026-12-25：log-only 事件建索引但默认不返回；显式 surfaces 过滤可检索
  if (defaultSurfaceForType(event.type) === 'log-only') {
    return {
      kind: 'message',
      ...(messageId ? { messageId } : {}),
      content: extractLogOnlyText(data),
    };
  }
  // 其余非消息面事件（如 thinking 等）保持不索引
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
    this.eventRevision = makeEventRevision(generation, lastSeq, events.length);
    this.build();
  }

  /** 持久化快照（仅派生索引数据，可校验/可重建） */
  toSnapshot(): SessionEventLogSearchIndexSnapshot {
    return {
      version: 2,
      eventRevision: this.eventRevision,
      documents: this.documents.map((doc) => ({
        seq: doc.seq,
        type: doc.type,
        time: doc.time,
        ...(doc.role ? { role: doc.role } : {}),
        ...(doc.toolName ? { toolName: doc.toolName } : {}),
        ...(doc.messageId ? { messageId: doc.messageId } : {}),
        surface: doc.surface,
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
    if (
      (raw.version !== 1 && raw.version !== 2) ||
      !Array.isArray(raw.documents)
    ) {
      return null;
    }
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
      let surface: SessionEventSearchSurface;
      if (raw.version === 2) {
        if (!isSearchSurface(item.surface)) return null;
        surface = item.surface;
      } else {
        // v1 无 surface 字段：按事件类型降级为 current/log-only
        surface = defaultSurfaceForType(item.type);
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
        surface,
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
    const surfaces = classifyEventSearchSurfaces(this.events);
    for (const event of this.events) {
      const surface =
        surfaces.get(event.seq) ?? defaultSurfaceForType(event.type);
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
        surface,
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
    const allowedSurfaces = options.surfaces ? new Set(options.surfaces) : null;
    const matched: SessionEventLogSearchHit[] = [];
    for (const doc of this.documents) {
      if (allowedTypes && !allowedTypes.has(doc.type)) continue;
      if (
        allowedKinds &&
        !allowedKinds.has(
          doc.type.startsWith('tool/') || doc.type === 'assistant/tool_call'
            ? 'tool'
            : 'message'
        )
      ) {
        continue;
      }
      if (allowedSurfaces) {
        if (!allowedSurfaces.has(doc.surface)) continue;
      } else if (doc.surface === 'log-only') {
        // 保持旧语义：默认只检索消息面事件（current + shadowed）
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
        surface: doc.surface,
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
