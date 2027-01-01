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
  private readonly entries = new Map<
    string,
    { identity: string; value: T; approxBytes: number; sessionId: string }
  >();
  private approxBytes = 0;
  private evictions = 0;
  private rejectedOversize = 0;

  constructor(
    private readonly maxEntries = 128,
    private readonly maxBytes = 64 * 1024 * 1024
  ) {}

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
  getStats(): SessionLogProjectionCacheStats {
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

  clear(): void {
    this.entries.clear();
  }
}
