/**
 * 搜索缓存（TTL + 简单 FIFO/LRU 淘汰），从 KnowledgeRouter 拆出。
 */
export class SearchCache<T> {
  private entries = new Map<string, { value: T; expiresAt: number }>();
  private readonly ttlMs: number;
  private readonly maxSize: number;

  constructor(ttlMs: number, maxSize: number) {
    // issue #2486：非法 TTL 归一为 0（不缓存），避免 expiresAt=NaN 永不过期
    this.ttlMs =
      typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0
        ? Math.floor(ttlMs)
        : 0;
    this.maxSize = maxSize;
  }

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (!Number.isFinite(entry.expiresAt) || entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: T): void {
    const maxSize = Number.isNaN(this.maxSize) ? 0 : Math.floor(this.maxSize);
    if (maxSize <= 0 || this.ttlMs <= 0) return;
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= maxSize) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, { value, expiresAt: Date.now() + this.ttlMs });
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}
