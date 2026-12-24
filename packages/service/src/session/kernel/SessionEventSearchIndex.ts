/**
 * 阶段 P2（2026-12-22）：事件重建的会话文本索引（可丢弃可重建缓存）。
 *
 * 仅索引派生消息面正文（与 `searchProjectedMessages` 同一数据源）；查询按词项 AND
 * 匹配，命中分数为各词项出现次数之和，排序稳定：score desc → timestamp asc → id asc。
 */
import type { LiriEvent } from "../types/events";
import {
  SESSION_FORMAT_ERROR_KIND,
  SessionFormatUnsupportedError,
} from "../contracts/sessionPersistenceContract";
import { deriveSessionSurface } from "./SessionSurfaceProjection";
import type { SessionProjectionOverlay } from "./SessionMessageProjectionOverlay";

export interface SessionSearchHit {
  id: string;
  role: string;
  content: string;
  timestamp: number;
  score: number;
}

export interface SessionSearchIndexOptions {
  limit?: number;
}

interface IndexedDocument {
  id: string;
  role: string;
  content: string;
  timestamp: number;
  tokens: Map<string, number>;
}

const TOKEN_RE = /[\p{L}\p{N}_-]+/gu;

export function tokenizeSessionText(text: string): string[] {
  const lowered = text.toLowerCase();
  const tokens: string[] = [];
  for (const match of lowered.matchAll(TOKEN_RE)) {
    if (match[0].length > 0) tokens.push(match[0]);
  }
  return tokens;
}

export class SessionEventSearchIndex {
  private events: LiriEvent[] = [];
  private documents: IndexedDocument[] | null = null;
  private postings: Map<string, Set<number>> | null = null;
  private overlay: SessionProjectionOverlay | null = null;

  constructor(
    initialEvents: readonly LiriEvent[] = [],
    overlay?: SessionProjectionOverlay | null,
  ) {
    this.overlay = overlay ?? null;
    this.load(initialEvents);
  }

  load(
    events: readonly LiriEvent[],
    overlay?: SessionProjectionOverlay | null,
  ): void {
    if (overlay !== undefined) this.overlay = overlay;
    let lastSeq = 0;
    for (const event of events) {
      if (event.seq <= lastSeq) {
        throw new SessionFormatUnsupportedError(
          `non-monotonic event seq during search index load: ${event.seq} <= ${lastSeq}`,
          SESSION_FORMAT_ERROR_KIND.seqGap,
        );
      }
      lastSeq = event.seq;
    }
    this.events = [...events];
    this.invalidate();
  }

  append(event: LiriEvent): void {
    const lastSeq =
      this.events.length > 0 ? this.events[this.events.length - 1].seq : 0;
    if (event.seq <= lastSeq) {
      throw new SessionFormatUnsupportedError(
        `non-monotonic event seq during search index append: ${event.seq} <= ${lastSeq}`,
        SESSION_FORMAT_ERROR_KIND.seqGap,
      );
    }
    this.events.push(event);
    this.invalidate();
  }

  /** 丢弃倒排缓存；下次查询从事件重建 */
  invalidate(): void {
    this.documents = null;
    this.postings = null;
  }

  get eventCount(): number {
    return this.events.length;
  }

  get lastSeq(): number {
    return this.events.length > 0 ? this.events[this.events.length - 1].seq : 0;
  }

  getEvents(): LiriEvent[] {
    return [...this.events];
  }

  private ensureIndex(): {
    documents: IndexedDocument[];
    postings: Map<string, Set<number>>;
  } {
    if (this.documents && this.postings) {
      return { documents: this.documents, postings: this.postings };
    }
    const projection = deriveSessionSurface(this.events, this.overlay);
    const documents: IndexedDocument[] = [];
    const postings = new Map<string, Set<number>>();
    for (const message of projection.messages) {
      const content = message.content ?? "";
      const tokens = new Map<string, number>();
      for (const token of tokenizeSessionText(content)) {
        tokens.set(token, (tokens.get(token) ?? 0) + 1);
      }
      const docIndex = documents.length;
      documents.push({
        id: message.id,
        role: message.role,
        content,
        timestamp: message.timestamp,
        tokens,
      });
      for (const token of tokens.keys()) {
        let set = postings.get(token);
        if (!set) {
          set = new Set<number>();
          postings.set(token, set);
        }
        set.add(docIndex);
      }
    }
    this.documents = documents;
    this.postings = postings;
    return { documents, postings };
  }

  search(
    query: string,
    options: SessionSearchIndexOptions = {},
  ): SessionSearchHit[] {
    const queryTokens = [...new Set(tokenizeSessionText(query))];
    if (queryTokens.length === 0) return [];
    const { documents, postings } = this.ensureIndex();
    const sets = queryTokens.map((token) => postings.get(token));
    if (sets.some((set) => !set || set.size === 0)) return [];

    let candidates: Set<number> | null = null;
    for (const set of sets) {
      if (!set) return [];
      if (candidates === null) {
        candidates = new Set(set);
      } else {
        for (const docIndex of [...candidates]) {
          if (!set.has(docIndex)) candidates.delete(docIndex);
        }
      }
      if (candidates.size === 0) return [];
    }
    if (candidates === null) return [];

    const hits: SessionSearchHit[] = [];
    for (const docIndex of candidates) {
      const doc = documents[docIndex];
      let score = 0;
      for (const token of queryTokens) {
        score += doc.tokens.get(token) ?? 0;
      }
      hits.push({
        id: doc.id,
        role: doc.role,
        content: doc.content,
        timestamp: doc.timestamp,
        score,
      });
    }
    hits.sort(
      (a, b) =>
        b.score - a.score ||
        a.timestamp - b.timestamp ||
        a.id.localeCompare(b.id),
    );
    return options.limit && options.limit > 0
      ? hits.slice(0, options.limit)
      : hits;
  }
}
