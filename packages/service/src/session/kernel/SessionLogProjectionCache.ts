import { registerMemoryAttributionProvider } from '@openliri/infra/monitoring/memProfile';
import { getMemoryPressureMonitor } from '@openliri/infra/monitoring';

export interface SessionLogProjectionIdentity {
  sessionId: string;
  generation: number;
  lastSeq: number;
  eventCount: number;
}

/**
 * 进程内全日志投影缓存（薄层）：只按 generation:lastSeq:eventCount 身份复用，
 * 不推进事实源；缓存条目可随时删除重建。
 */
export interface SessionLogProjectionCacheStats {
  entries: number;
  maxEntries: number;
  maxBytes: number;
  approxBytes: number;
  evictions: number;
  rejectedOversize: number;
  topSessions: Array<{ sessionId: string; approxBytes: number }>;
}

export class SessionLogProjectionCache<T> {
  private static readonly registry = new Set<
    SessionLogProjectionCache<unknown>
  >();
  private static nextLabel = 1;
  private readonly label: string;
  private readonly entries = new Map<
    string,
    { identity: string; value: T; approxBytes: number; sessionId: string }
  >();
  private approxBytes = 0;
  private evictions = 0;
  private rejectedOversize = 0;

  constructor(
    private readonly maxEntries = 128,
    private readonly maxBytes = 48 * 1024 * 1024,
    label?: string
  ) {
    this.label =
      label ?? `projection-cache-${SessionLogProjectionCache.nextLabel++}`;
    SessionLogProjectionCache.registry.add(
      this as unknown as SessionLogProjectionCache<unknown>
    );
  }

  /** #2919：聚合所有已实例化投影缓存的预算/占用/淘汰统计（内存归因与自检用） */
  static getAllStats(): Array<
    { label: string } & SessionLogProjectionCacheStats
  > {
    const result: Array<{ label: string } & SessionLogProjectionCacheStats> =
      [];
    for (const cache of SessionLogProjectionCache.registry) {
      result.push({ label: cache.label, ...cache.getStats() });
    }
    return result;
  }

  /** #2919：压力场景统一清空所有投影缓存（只清派生缓存，不推进事实源） */
  static clearAll(): number {
    let cleared = 0;
    for (const cache of SessionLogProjectionCache.registry) {
      const size = cache.entries.size;
      cache.clear();
      cleared += size;
    }
    return cleared;
  }

  private measureBytes(value: T): number {
    try {
      const serialized = JSON.stringify(value);
      return typeof serialized === 'string' ? serialized.length : 0;
    } catch {
      // @ignore-catch — 不可序列化值只阻止缓存大小估算，不影响读取
      return 0;
    }
  }

  private keyOf(
    kind: string,
    identity: SessionLogProjectionIdentity
  ): { key: string; version: string } {
    return {
      key: `${kind}:${identity.sessionId}`,
      version: `${identity.generation}:${identity.lastSeq}:${identity.eventCount}`,
    };
  }

  /** 仅读取命中项；身份不匹配或不存在返回 undefined（不触发计算/读盘） */
  get(kind: string, identity: SessionLogProjectionIdentity): T | undefined {
    const { key, version } = this.keyOf(kind, identity);
    const hit = this.entries.get(key);
    return hit && hit.identity === version ? hit.value : undefined;
  }

  set(kind: string, identity: SessionLogProjectionIdentity, value: T): void {
    const { key, version } = this.keyOf(kind, identity);
    const bytes = this.measureBytes(value);
    const previous = this.entries.get(key);
    if (previous) {
      this.entries.delete(key);
      this.approxBytes -= previous.approxBytes;
    }
    // #2919：单值超过字节预算时不入缓存，防止单次大会话事件数组常驻 old_space。
    if (bytes > this.maxBytes) {
      this.rejectedOversize += 1;
      return;
    }
    this.entries.set(key, {
      identity: version,
      value,
      approxBytes: bytes,
      sessionId: identity.sessionId,
    });
    this.approxBytes += bytes;
    while (
      this.entries.size > this.maxEntries ||
      (this.approxBytes > this.maxBytes && this.entries.size > 1)
    ) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      const entry = this.entries.get(oldest);
      if (entry) this.approxBytes -= entry.approxBytes;
      this.entries.delete(oldest);
      this.evictions += 1;
    }
  }

  /** #2919：供 memoryAttribution / 自检读取的轻量预算与 top sessions 统计 */
  getStats(): SessionLogProjectionCacheStats & { label?: string } {
    const bySession = new Map<string, number>();
    for (const entry of this.entries.values()) {
      bySession.set(
        entry.sessionId,
        (bySession.get(entry.sessionId) ?? 0) + entry.approxBytes
      );
    }
    return {
      entries: this.entries.size,
      maxEntries: this.maxEntries,
      maxBytes: this.maxBytes,
      approxBytes: this.approxBytes,
      evictions: this.evictions,
      rejectedOversize: this.rejectedOversize,
      topSessions: [...bySession.entries()]
        .map(([sessionId, bytes]) => ({ sessionId, approxBytes: bytes }))
        .sort((a, b) => b.approxBytes - a.approxBytes)
        .slice(0, 5),
    };
  }

  getOrCompute(
    kind: string,
    identity: SessionLogProjectionIdentity,
    compute: () => T
  ): T {
    const hit = this.get(kind, identity);
    if (hit !== undefined) return hit;
    const value = compute();
    this.set(kind, identity, value);
    return value;
  }

  /** #2919：清空条目并归零字节统计 */
  clear(): void {
    this.entries.clear();
    this.approxBytes = 0;
  }
}

// #2919：投影缓存统一向内存归因注册（聚合 entries/bytes/top sessions），L1+ 压力主动清空
registerMemoryAttributionProvider({
  name: 'sessionLogProjectionCache',
  collect: () => {
    const caches = SessionLogProjectionCache.getAllStats();
    return {
      entries: caches.reduce((sum, cache) => sum + cache.entries, 0),
      bytes: caches.reduce((sum, cache) => sum + cache.approxBytes, 0),
      details: { caches },
    };
  },
});

getMemoryPressureMonitor().subscribe((level) => {
  if (level >= 2) SessionLogProjectionCache.clearAll();
});
