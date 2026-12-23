/**
 * 搜索内核结果合并：内核承载会话的旧索引结果视为陈旧，必须剔除；
 * 非内核会话保留旧搜索结果，内核命中再合并覆盖（字段级合并 metadata）。
 */
import type { UnifiedSession, SessionFilter } from "../types/UnifiedSession.js";
import type { FTSSearchMeta, FTSSearchResult } from "../FTS5SearchEngine.js";

/** 与旧存储 matchesFilter 同口径的会话筛选（会话列表合并后统一应用）。 */
export function matchesSessionFilter(
  session: UnifiedSession,
  filter: SessionFilter,
): boolean {
  if (filter.type && session.type !== filter.type) return false;
  if (filter.status && session.status !== filter.status) return false;
  if (filter.agentId && session.agentId !== filter.agentId) return false;
  if (filter.startDate && session.createdAt < filter.startDate) return false;
  if (filter.endDate && session.createdAt > filter.endDate) return false;
  return true;
}

export async function mergeKernelSessionSearchHits(params: {
  hits: UnifiedSession[];
  kernelHits: UnifiedSession[] | null;
  isKernelSession?: (sessionId: string) => Promise<boolean>;
  /** 旧存储会话元数据（用于合并 owner/projectId/temporary 等内核投影不含字段） */
  getStoredSession?: (sessionId: string) => Promise<UnifiedSession | null>;
}): Promise<void> {
  if (params.kernelHits === null) return;
  const ownership = new Map<string, boolean>();
  const isKernelOwned = async (sessionId: string): Promise<boolean> => {
    if (!params.isKernelSession) return false;
    const cached = ownership.get(sessionId);
    if (cached !== undefined) return cached;
    const owned = await params.isKernelSession(sessionId);
    ownership.set(sessionId, owned);
    return owned;
  };
  const byId = new Map<string, UnifiedSession>();
  for (const session of params.hits) {
    if (await isKernelOwned(session.id)) continue;
    byId.set(session.id, session);
  }
  for (const kernelSession of params.kernelHits) {
    const existing =
      byId.get(kernelSession.id) ??
      (params.getStoredSession
        ? ((await params.getStoredSession(kernelSession.id)) ?? undefined)
        : undefined);
    if (existing) {
      byId.set(kernelSession.id, {
        ...existing,
        ...kernelSession,
        metadata: {
          ...existing.metadata,
          ...kernelSession.metadata,
        },
      });
    } else {
      byId.set(kernelSession.id, kernelSession);
    }
  }
  const merged = [...byId.values()].sort(
    (a, b) =>
      (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) ||
      a.id.localeCompare(b.id),
  );
  params.hits.splice(0, params.hits.length, ...merged);
}

function sessionIdOfResult(result: FTSSearchResult): string | undefined {
  const doc = result.document as unknown as {
    sessionId?: unknown;
    metadata?: { sessionId?: unknown };
  };
  if (typeof doc.sessionId === "string" && doc.sessionId) return doc.sessionId;
  if (typeof doc.metadata?.sessionId === "string" && doc.metadata.sessionId) {
    return doc.metadata.sessionId;
  }
  return undefined;
}

export async function mergeKernelMessageSearch(params: {
  legacyResult: { results: FTSSearchResult[]; meta: FTSSearchMeta };
  kernelResult: { results: FTSSearchResult[]; meta: FTSSearchMeta } | null;
  isKernelSession?: (sessionId: string) => Promise<boolean>;
  limit?: number;
  /** 允许的会话范围（非本地租户必须传入 scopedIds；内核结果越界直接丢弃） */
  allowedSessionIds?: Set<string>;
}): Promise<{ results: FTSSearchResult[]; meta: FTSSearchMeta }> {
  if (params.kernelResult === null) return params.legacyResult;
  const ownership = new Map<string, boolean>();
  const isKernelOwned = async (sessionId: string): Promise<boolean> => {
    if (!params.isKernelSession) return false;
    const cached = ownership.get(sessionId);
    if (cached !== undefined) return cached;
    const owned = await params.isKernelSession(sessionId);
    ownership.set(sessionId, owned);
    return owned;
  };
  const byId = new Map<string, FTSSearchResult>();
  for (const result of params.legacyResult.results) {
    const sessionId = sessionIdOfResult(result);
    if (sessionId && (await isKernelOwned(sessionId))) continue;
    byId.set(result.document.id, result);
  }
  for (const result of params.kernelResult.results) {
    if (params.allowedSessionIds) {
      const sessionId = sessionIdOfResult(result);
      if (!sessionId || !params.allowedSessionIds.has(sessionId)) continue;
    }
    if (!byId.has(result.document.id)) {
      byId.set(result.document.id, result);
    }
  }
  const merged = [...byId.values()].sort(
    (a, b) =>
      b.score - a.score ||
      a.document.timestamp - b.document.timestamp ||
      a.document.id.localeCompare(b.document.id),
  );
  const limited =
    params.limit && params.limit > 0 ? merged.slice(0, params.limit) : merged;
  return {
    results: limited,
    meta: {
      skippedShards:
        params.legacyResult.meta.skippedShards +
        params.kernelResult.meta.skippedShards,
      timedOut:
        params.legacyResult.meta.timedOut || params.kernelResult.meta.timedOut,
    },
  };
}
