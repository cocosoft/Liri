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
  get(
    kind: string,
    identity: SessionLogProjectionIdentity
  ): T | undefined {
    const { key, version } = this.keyOf(kind, identity);
    const hit = this.entries.get(key);
    return hit && hit.identity === version ? hit.value : undefined;
  }

  set(
    kind: string,
    identity: SessionLogProjectionIdentity,
    value: T
  ): void {
    const { key, version } = this.keyOf(kind, identity);
    this.entries.delete(key);
    this.entries.set(key, { identity: version, value });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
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
