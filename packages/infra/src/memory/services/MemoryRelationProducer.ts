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
