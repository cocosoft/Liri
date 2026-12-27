/**
 * 关系图生产者（GitHub #370）：维护期按 tags 重建 tag 关联边。
 * 同一 tag 下两两建边（每 tag 最多 50 条，避免大 tag 桶 O(N²) 爆炸）；
 * 共享多个 tag 的记忆对提高 strength。
 */
import type { Memory } from '../types/Memory';
import { memoryRelationGraph } from '../utils/MemoryRelationGraph';

const MAX_MEMORIES_PER_TAG = 50;

export function rebuildTagRelationGraph(memories: Memory[]): number {
  const byTag = new Map<string, string[]>();
  for (const memory of memories) {
    const seenTags = new Set<string>();
    for (const raw of memory.metadata?.tags ?? []) {
      const tag = typeof raw === 'string' ? raw.trim() : '';
      if (!tag || seenTags.has(tag)) continue;
      seenTags.add(tag);
      const ids = byTag.get(tag) ?? [];
      if (ids.length >= MAX_MEMORIES_PER_TAG) continue;
      ids.push(memory.id);
      byTag.set(tag, ids);
    }
  }

  const pairs = new Map<
    string,
    { sourceId: string; targetId: string; shared: number }
  >();
  for (const ids of byTag.values()) {
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const a = ids[i] < ids[j] ? ids[i] : ids[j];
        const b = ids[i] < ids[j] ? ids[j] : ids[i];
        const key = `${a}||${b}`;
        const existing = pairs.get(key);
        if (existing) existing.shared += 1;
        else pairs.set(key, { sourceId: a, targetId: b, shared: 1 });
      }
    }
  }

  const now = Date.now();
  memoryRelationGraph.deserialize(
    Array.from(pairs.values()).map((pair) => ({
      sourceId: pair.sourceId,
      targetId: pair.targetId,
      relationType: 'tag' as const,
      strength: Math.min(1, 0.5 + 0.1 * (pair.shared - 1)),
      createdAt: now,
    }))
  );
  return pairs.size;
}

function normalizeTagList(tags: string[] | undefined): Set<string> {
  const result = new Set<string>();
  for (const raw of tags ?? []) {
    const tag = typeof raw === 'string' ? raw.trim() : '';
    if (tag) result.add(tag);
  }
  return result;
}

/**
 * GitHub #439：写路径增量更新某条记忆的 tag 关系边。
 * 仅移除并重建与该 memory 相关的边，不触碰其它记忆之间的边；
 * 候选集通常来自 recentSummaryCache，空/不全时由维护期全量重建兜底。
 */
export function upsertTagRelationsForMemory(
  memory: Memory,
  candidates: Memory[]
): number {
  memoryRelationGraph.removeMemory(memory.id);
  const myTags = normalizeTagList(memory.metadata?.tags);
  if (myTags.size === 0) return 0;
  let added = 0;
  const now = Date.now();
  for (const other of candidates) {
    if (other.id === memory.id) continue;
    const otherTags = normalizeTagList(other.metadata?.tags);
    let shared = 0;
    for (const tag of myTags) {
      if (otherTags.has(tag)) shared += 1;
    }
    if (shared === 0) continue;
    const sourceId = memory.id < other.id ? memory.id : other.id;
    const targetId = memory.id < other.id ? other.id : memory.id;
    memoryRelationGraph.addRelation({
      sourceId,
      targetId,
      relationType: 'tag',
      strength: Math.min(1, 0.5 + 0.1 * (shared - 1)),
      createdAt: now,
    });
    added += 1;
  }
  return added;
}
