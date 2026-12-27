import type { LiriEvent } from '../types/events';
import { classifyEventSearchSurfaces } from './SessionEventLogSearchIndex';

/** 2026-12-26（对标 Codex thread/searchOccurrences）：会话可见文本出现级查找 */
export interface SessionSearchOccurrence {
  seq: number;
  role: 'user' | 'assistant';
  messageId?: string;
  turnId?: string;
  occurrenceIndex: number;
  snippet: string;
  /** 匹配在 snippet 内的 UTF-16 区间 [start, end) */
  snippetMatchRange: { start: number; end: number };
}

export interface SessionSearchOccurrencesOptions {
  limit?: number;
  cursor?: string;
  caseSensitive?: boolean;
}

export interface SessionSearchOccurrencesResult {
  occurrences: SessionSearchOccurrence[];
  total: number;
  nextCursor?: string;
  eventRevision: string;
}

const CONTEXT_BEFORE = 48;
const CONTEXT_AFTER = 96;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

interface OccurrenceDocument {
  seq: number;
  role: 'user' | 'assistant';
  messageId?: string;
  turnId?: string;
  text: string;
}

function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), 'utf8').toString('base64url');
}

function decodeCursor(raw: string): number | null {
  try {
    const parsed = JSON.parse(
      Buffer.from(raw, 'base64url').toString('utf8')
    ) as { offset?: unknown };
    return typeof parsed.offset === 'number' &&
      Number.isInteger(parsed.offset) &&
      parsed.offset >= 0
      ? parsed.offset
      : null;
  } catch {
    // @ignore-catch — 非法 occurrence cursor 按首页处理
    return null;
  }
}

function extractOccurrenceDocuments(
  events: readonly LiriEvent[]
): OccurrenceDocument[] {
  const surfaces = classifyEventSearchSurfaces(events);
  const docs: OccurrenceDocument[] = [];
  let currentTurnId: string | undefined;
  for (const event of events) {
    const data = (event.data ?? {}) as Record<string, unknown>;
    if (event.type === 'turn/start') {
      if (typeof data.turn === 'number' || typeof data.turn === 'string') {
        currentTurnId = String(data.turn);
      }
      continue;
    }
    if (
      event.type !== 'user/message' &&
      event.type !== 'assistant/text' &&
      event.type !== 'assistant/text-batch'
    ) {
      continue;
    }
    if (surfaces.get(event.seq) !== 'current') continue;
    const content = typeof data.content === 'string' ? data.content : '';
    if (content.length === 0) continue;
    docs.push({
      seq: event.seq,
      role: event.type === 'user/message' ? 'user' : 'assistant',
      ...(typeof data.messageId === 'string' && data.messageId.length > 0
        ? { messageId: data.messageId }
        : {}),
      ...(currentTurnId ? { turnId: currentTurnId } : {}),
      text: content,
    });
  }
  return docs;
}

function buildSnippet(
  text: string,
  matchStart: number,
  matchLength: number
): { snippet: string; snippetMatchRange: { start: number; end: number } } {
  const start = Math.max(0, matchStart - CONTEXT_BEFORE);
  const end = Math.min(text.length, matchStart + matchLength + CONTEXT_AFTER);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  const snippet = `${prefix}${text.slice(start, end)}${suffix}`;
  const rangeStart = prefix.length + (matchStart - start);
  return {
    snippet,
    snippetMatchRange: { start: rangeStart, end: rangeStart + matchLength },
  };
}

export function searchSessionOccurrences(
  events: readonly LiriEvent[],
  query: string,
  options: SessionSearchOccurrencesOptions = {}
): SessionSearchOccurrencesResult {
  const lastSeq = events.length > 0 ? events[events.length - 1].seq : 0;
  const eventRevision = `occurrence:${lastSeq}:${events.length}`;
  const normalizedQuery = query.trim();
  if (normalizedQuery.length === 0) {
    return { occurrences: [], total: 0, eventRevision };
  }
  const caseSensitive = options.caseSensitive === true;
  const haystackQuery = caseSensitive
    ? normalizedQuery
    : normalizedQuery.toLowerCase();
  const docs = extractOccurrenceDocuments(events);
  const all: SessionSearchOccurrence[] = [];
  for (const doc of docs) {
    const haystack = caseSensitive ? doc.text : doc.text.toLowerCase();
    let from = 0;
    let occurrenceIndex = 0;
    while (from <= haystack.length - haystackQuery.length) {
      const matchStart = haystack.indexOf(haystackQuery, from);
      if (matchStart < 0) break;
      const { snippet, snippetMatchRange } = buildSnippet(
        doc.text,
        matchStart,
        normalizedQuery.length
      );
      all.push({
        seq: doc.seq,
        role: doc.role,
        ...(doc.messageId ? { messageId: doc.messageId } : {}),
        ...(doc.turnId ? { turnId: doc.turnId } : {}),
        occurrenceIndex,
        snippet,
        snippetMatchRange,
      });
      occurrenceIndex += 1;
      from = matchStart + Math.max(1, haystackQuery.length);
    }
  }
  const limitRaw =
    typeof options.limit === 'number' &&
    Number.isFinite(options.limit) &&
    options.limit > 0
      ? Math.floor(options.limit)
      : DEFAULT_LIMIT;
  const limit = Math.min(MAX_LIMIT, limitRaw);
  const offset = options.cursor ? (decodeCursor(options.cursor) ?? 0) : 0;
  const occurrences = all.slice(offset, offset + limit);
  return {
    occurrences,
    total: all.length,
    ...(offset + occurrences.length < all.length
      ? { nextCursor: encodeCursor(offset + occurrences.length) }
      : {}),
    eventRevision,
  };
}
