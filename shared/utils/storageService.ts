/**
 * 前端 storage 统一封装（#2968）。
 *
 * - 命名空间 + 版本化 key：`<namespace>:v<version>:<name>`；
 * - 统一 JSON envelope（`{ v, value, exp? }`）与 TTL 过期语义；
 * - 读写/配额异常一律 fail-safe（读取返回 fallback，写入返回 false），不抛给 UI；
 * - `legacyKey` 支持一次性读取旧裸 key 并迁到新 key；
 * - `storage` 由调用方注入（浏览器传 localStorage/sessionStorage，单测传内存假实现）。
 */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  key?(index: number): string | null;
  readonly length?: number;
}

export interface StorageServiceOptions {
  namespace?: string;
  version?: number;
  now?: () => number;
}

export interface ReadOptions {
  /** 旧裸 key：新 key 不存在时读取并迁移（字符串原样 / JSON 按值解析） */
  legacyKey?: string;
}

interface StorageEnvelope<T> {
  v: number;
  value: T;
  exp?: number;
}

const DEFAULT_NAMESPACE = 'liri';
const DEFAULT_VERSION = 1;

export class StorageService {
  private readonly namespace: string;
  private readonly version: number;
  private readonly now: () => number;

  constructor(
    private readonly storage: StorageLike,
    options: StorageServiceOptions = {}
  ) {
    this.namespace = options.namespace?.trim() || DEFAULT_NAMESPACE;
    this.version = options.version ?? DEFAULT_VERSION;
    this.now = options.now ?? Date.now;
  }

  key(name: string): string {
    return `${this.namespace}:v${this.version}:${name}`;
  }

  private prefix(): string {
    return `${this.namespace}:v${this.version}:`;
  }

  private readEnvelope<T>(name: string): StorageEnvelope<T> | null {
    const raw = this.safeGet(this.key(name));
    if (raw === null) return null;
    try {
      const parsed = JSON.parse(raw) as StorageEnvelope<T>;
      if (!parsed || typeof parsed !== 'object' || !('value' in parsed)) {
        this.safeRemove(this.key(name));
        return null;
      }
      if (parsed.exp !== undefined) {
        if (typeof parsed.exp !== 'number' || parsed.exp <= this.now()) {
          this.safeRemove(this.key(name));
          return null;
        }
      }
      return parsed;
    } catch {
      this.safeRemove(this.key(name));
      return null;
    }
  }

  private safeGet(key: string): string | null {
    try {
      return this.storage.getItem(key);
    } catch {
      return null;
    }
  }

  private safeSet(key: string, value: string): boolean {
    try {
      this.storage.setItem(key, value);
      return true;
    } catch {
      return false;
    }
  }

  private safeRemove(key: string): boolean {
    try {
      this.storage.removeItem(key);
      return true;
    } catch {
      return false;
    }
  }

  get<T>(name: string, fallback: T, options: ReadOptions = {}): T {
    const envelope = this.readEnvelope<T>(name);
    if (envelope) return envelope.value;
    if (options.legacyKey !== undefined) {
      const legacy = this.safeGet(options.legacyKey);
      if (legacy !== null) {
        try {
          const value = JSON.parse(legacy) as T;
          this.set(name, value);
          this.safeRemove(options.legacyKey);
          return value;
        } catch {
          // 旧裸 key 不是 JSON：按字符串值迁移
          this.set(name, legacy as unknown as T);
          this.safeRemove(options.legacyKey);
          return legacy as unknown as T;
        }
      }
    }
    return fallback;
  }

  set<T>(name: string, value: T, ttlMs?: number): boolean {
    const envelope: StorageEnvelope<T> = { v: this.version, value };
    if (ttlMs !== undefined) {
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) return false;
      envelope.exp = this.now() + ttlMs;
    }
    return this.safeSet(this.key(name), JSON.stringify(envelope));
  }

  getString(name: string, fallback: string | null, options: ReadOptions = {}): string | null {
    const envelope = this.readEnvelope<string>(name);
    if (envelope) return typeof envelope.value === 'string' ? envelope.value : fallback;
    if (options.legacyKey !== undefined) {
      const legacy = this.safeGet(options.legacyKey);
      if (legacy !== null) {
        this.set(name, legacy);
        this.safeRemove(options.legacyKey);
        return legacy;
      }
    }
    return fallback;
  }

  setString(name: string, value: string, ttlMs?: number): boolean {
    return this.set(name, value, ttlMs);
  }

  remove(name: string): boolean {
    return this.safeRemove(this.key(name));
  }

  /** 清理命名空间 + 当前版本下的全部 key，返回清理数量。 */
  clearNamespace(): number {
    const prefix = this.prefix();
    const keys = this.allKeys().filter((k) => k.startsWith(prefix));
    let removed = 0;
    for (const key of keys) {
      if (this.safeRemove(key)) removed += 1;
    }
    return removed;
  }

  /** 清理命名空间下已过期的 key，返回清理数量（供启动/定时维护调用）。 */
  sweepExpired(): number {
    const prefix = this.prefix();
    let removed = 0;
    for (const key of this.allKeys()) {
      if (!key.startsWith(prefix)) continue;
      const raw = this.safeGet(key);
      if (raw === null) continue;
      try {
        const parsed = JSON.parse(raw) as StorageEnvelope<unknown>;
        if (
          parsed &&
          typeof parsed === 'object' &&
          typeof parsed.exp === 'number' &&
          parsed.exp <= this.now()
        ) {
          if (this.safeRemove(key)) removed += 1;
        }
      } catch {
        // 损坏数据按无效处理并清理，避免持续占用配额
        if (this.safeRemove(key)) removed += 1;
      }
    }
    return removed;
  }

  private allKeys(): string[] {
    const keys: string[] = [];
    try {
      const length = this.storage.length;
      if (typeof length !== 'number' || typeof this.storage.key !== 'function') {
        return keys;
      }
      for (let i = 0; i < length; i += 1) {
        const k = this.storage.key(i);
        if (k) keys.push(k);
      }
    } catch {
      return [];
    }
    return keys;
  }
}

export function createStorageService(
  storage: StorageLike,
  options: StorageServiceOptions = {}
): StorageService {
  return new StorageService(storage, options);
}
