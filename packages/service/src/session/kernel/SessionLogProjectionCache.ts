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
export class SessionLogProjectionCache<T> {
  private readonly entries = new Map<
    string,
    { identity: string; value: T }
  >();

  constructor(private readonly maxEntries = 128) {}

  getOrCompute(
    kind: string,
    identity: SessionLogProjectionIdentity,
    compute: () => T
  ): T {
    const key = `${kind}:${identity.sessionId}`;
    const version = `${identity.generation}:${identity.lastSeq}:${identity.eventCount}`;
    const hit = this.entries.get(key);
    if (hit && hit.identity === version) return hit.value;
    const value = compute();
    this.entries.delete(key);
    this.entries.set(key, { identity: version, value });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return value;
  }

  clear(): void {
    this.entries.clear();
  }
}
