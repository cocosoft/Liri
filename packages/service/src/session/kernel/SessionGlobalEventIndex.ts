import type { LiriEvent } from '../types/events';
import {
  rankGlobalEventHits,
  type GlobalSessionEventHit,
} from './SessionGlobalEventSearch';
import {
  SessionEventLogSearchIndex,
  type SessionEventLogSearchIndexSnapshot,
  type SessionEventSearchSurface,
} from './SessionEventLogSearchIndex';

export interface GlobalIndexIdentity {
  generation: number;
  lastSeq: number;
  eventCount: number;
}

export interface UpsertGlobalSessionInput {
  sessionId: string;
  title?: string;
  archived?: boolean;
  generation: number;
  events: readonly LiriEvent[];
}

export interface GlobalEventIndexSnapshotSession {
  sessionId: string;
  title?: string;
  archived: boolean;
  identity: GlobalIndexIdentity;
  search: SessionEventLogSearchIndexSnapshot;
}

export interface SessionGlobalEventIndexSnapshot {
  version: 1;
  sessions: GlobalEventIndexSnapshotSession[];
}

interface Entry {
  sessionId: string;
  title?: string;
  archived: boolean;
  identity: GlobalIndexIdentity;
  index: SessionEventLogSearchIndex;
}

export interface GlobalEventIndexSearchOptions {
  kinds?: Array<'message' | 'tool'>;
  types?: readonly string[];
  surfaces?: readonly SessionEventSearchSurface[];
  includeArchived?: boolean;
  perSessionLimit?: number;
}

export interface GlobalEventIndexSearchResult {
  hits: GlobalSessionEventHit[];
  perSessionTruncated: boolean;
}

/**
 * 2026-12-25：全局会话事件索引（由逐会话事件搜索索引合并的可重建派生层）。
 * 支持会话级 upsert/remove、快照序列化与版本校验；不取代事件事实源。
 */
export class SessionGlobalEventIndex {
  private readonly entries = new Map<string, Entry>();

  get size(): number {
    return this.entries.size;
  }

  hasSession(sessionId: string): boolean {
    return this.entries.has(sessionId);
  }

  upsertSession(input: UpsertGlobalSessionInput): void {
    const lastSeq =
      input.events.length > 0
        ? input.events[input.events.length - 1].seq
        : 0;
    const identity: GlobalIndexIdentity = {
      generation: input.generation,
      lastSeq,
      eventCount: input.events.length,
    };
    const existing = this.entries.get(input.sessionId);
    if (
      existing &&
      existing.identity.generation === identity.generation &&
      existing.identity.lastSeq === identity.lastSeq &&
      existing.identity.eventCount === identity.eventCount &&
      existing.title === input.title &&
      existing.archived === (input.archived === true)
    ) {
      return;
    }
    const index = new SessionEventLogSearchIndex(
      input.events,
      input.generation
    );
    this.upsertIndex(input.sessionId, identity, index, {
      ...(input.title ? { title: input.title } : {}),
      archived: input.archived === true,
    });
  }

  upsertIndex(
    sessionId: string,
    identity: GlobalIndexIdentity,
    index: SessionEventLogSearchIndex,
    meta: { title?: string; archived?: boolean } = {}
  ): void {
    this.entries.set(sessionId, {
      sessionId,
      ...(meta.title ? { title: meta.title } : {}),
      archived: meta.archived === true,
      identity: { ...identity },
      index,
    });
  }

  removeSession(sessionId: string): boolean {
    return this.entries.delete(sessionId);
  }

  search(
    query: string,
    options: GlobalEventIndexSearchOptions = {}
  ): GlobalEventIndexSearchResult {
    const limit = Math.max(
      1,
      Math.min(options.perSessionLimit ?? 100, 100)
    );
    const allHits: GlobalSessionEventHit[] = [];
    let perSessionTruncated = false;
    for (const entry of this.entries.values()) {
      if (!options.includeArchived && entry.archived) continue;
      const result = entry.index.searchEvents(query, {
        limit,
        ...(options.types && options.types.length > 0
          ? { types: [...options.types] }
          : {}),
        ...(options.kinds && options.kinds.length > 0
          ? { kinds: options.kinds }
          : {}),
        ...(options.surfaces && options.surfaces.length > 0
          ? { surfaces: options.surfaces }
          : {}),
      });
      if (result.total > result.hits.length) perSessionTruncated = true;
      for (const hit of result.hits) {
        allHits.push({
          ...hit,
          sessionId: entry.sessionId,
          ...(entry.title ? { sessionTitle: entry.title } : {}),
        });
      }
    }
    return {
      hits: rankGlobalEventHits(allHits),
      perSessionTruncated,
    };
  }

  toSnapshot(): SessionGlobalEventIndexSnapshot {
    return {
      version: 1,
      sessions: [...this.entries.values()].map((entry) => ({
        sessionId: entry.sessionId,
        ...(entry.title ? { title: entry.title } : {}),
        archived: entry.archived,
        identity: { ...entry.identity },
        search: entry.index.toSnapshot(),
      })),
    };
  }

  static fromSnapshot(
    raw: unknown
  ): SessionGlobalEventIndex | null {
    if (!raw || typeof raw !== 'object') return null;
    const snapshot = raw as {
      version?: unknown;
      sessions?: unknown;
    };
    if (snapshot.version !== 1 || !Array.isArray(snapshot.sessions)) {
      return null;
    }
    const index = new SessionGlobalEventIndex();
    for (const item of snapshot.sessions) {
      if (!item || typeof item !== 'object') return null;
      const session = item as Partial<GlobalEventIndexSnapshotSession>;
      if (
        typeof session.sessionId !== 'string' ||
        !session.identity ||
        typeof session.identity.generation !== 'number' ||
        typeof session.identity.lastSeq !== 'number' ||
        typeof session.identity.eventCount !== 'number' ||
        !session.search
      ) {
        return null;
      }
      const searchIndex = SessionEventLogSearchIndex.fromSnapshot(
        session.search,
        session.identity.generation
      );
      if (!searchIndex) return null;
      index.upsertIndex(
        session.sessionId,
        session.identity,
        searchIndex,
        {
          ...(typeof session.title === 'string'
            ? { title: session.title }
            : {}),
          archived: session.archived === true,
        }
      );
    }
    return index;
  }
}
