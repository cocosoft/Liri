/** 2026-12-26（Phase 12）：全局事件搜索结果的去重/合并纯函数。 */
export interface EventSearchHitLike {
  sessionId: string;
  seq: number;
  type: string;
  messageId?: string;
  score: number;
}

export function eventSearchHitKey(hit: EventSearchHitLike): string {
  return `${hit.sessionId}:${hit.seq}:${hit.type}:${hit.messageId ?? ""}`;
}

/** SSE partial 增量合并：按 key 去重取高分，按 score 降序截断 */
export function mergeEventSearchHits<T extends EventSearchHitLike>(
  prev: T[],
  incoming: T[],
  limit: number,
): T[] {
  const byKey = new Map<string, T>();
  for (const hit of [...prev, ...incoming]) {
    const key = eventSearchHitKey(hit);
    const existing = byKey.get(key);
    if (!existing || hit.score > existing.score) byKey.set(key, hit);
  }
  return [...byKey.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

/** 分页追加：保持前序顺序，仅追加未见过的 key */
export function appendEventSearchHits<T extends EventSearchHitLike>(
  prev: T[],
  incoming: T[],
): T[] {
  const seen = new Set(prev.map(eventSearchHitKey));
  const out = [...prev];
  for (const hit of incoming) {
    const key = eventSearchHitKey(hit);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(hit);
  }
  return out;
}
