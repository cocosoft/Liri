export interface CloudCacheScope {
  accountId: string;
  tenantId?: string;
  userId?: string;
}

export interface CloudScopeLease<T> {
  readonly key: string;
  get(): T | undefined;
  set(value: T): boolean;
  clear(): void;
  isCurrent(): boolean;
}

interface CacheEntry<T> {
  value: T;
  token: string;
}

function scopeKey(scope: CloudCacheScope): string {
  return [
    encodeURIComponent(scope.accountId),
    encodeURIComponent(scope.tenantId ?? '*'),
    encodeURIComponent(scope.userId ?? '*'),
  ].join(':');
}

/**
 * 本地缓存按 cloudAccountId/tenantId/userId 分桶（LF09）。
 * createLease() 捕获创建时的作用域代次：切换/登出/清理后，迟到响应调用
 * lease.set() 会被拒绝，避免旧作用域数据写入新作用域。
 */
export class ScopedCloudCache<T> {
  private readonly entries = new Map<string, CacheEntry<T>>();
  private readonly scopes = new Map<string, CloudCacheScope>();
  private readonly accountEpochs = new Map<string, number>();
  private readonly scopeEpochs = new Map<string, number>();
  private globalEpoch = 0;

  private tokenFor(scope: CloudCacheScope): string {
    const key = scopeKey(scope);
    const accountEpoch = this.accountEpochs.get(scope.accountId) ?? 0;
    const scopeEpoch = this.scopeEpochs.get(key) ?? 0;
    return `${this.globalEpoch}:${accountEpoch}:${scopeEpoch}`;
  }

  createLease(scope: CloudCacheScope): CloudScopeLease<T> {
    const key = scopeKey(scope);
    const token = this.tokenFor(scope);
    this.scopes.set(key, { ...scope });
    const currentToken = (): string => this.tokenFor(scope);
    return {
      key,
      get: () => {
        const entry = this.entries.get(key);
        return entry && entry.token === currentToken()
          ? entry.value
          : undefined;
      },
      set: (value: T) => {
        if (currentToken() !== token) return false;
        this.entries.set(key, { value, token });
        return true;
      },
      clear: () => {
        this.entries.delete(key);
      },
      isCurrent: () => currentToken() === token,
    };
  }

  get(scope: CloudCacheScope): T | undefined {
    return this.createLease(scope).get();
  }

  set(scope: CloudCacheScope, value: T): boolean {
    return this.createLease(scope).set(value);
  }

  invalidateScope(scope: CloudCacheScope): void {
    const key = scopeKey(scope);
    this.scopeEpochs.set(key, (this.scopeEpochs.get(key) ?? 0) + 1);
    this.entries.delete(key);
  }

  invalidateAccount(accountId: string): void {
    this.accountEpochs.set(
      accountId,
      (this.accountEpochs.get(accountId) ?? 0) + 1
    );
    for (const entry of [...this.entries.entries()]) {
      const [key, _value] = entry;
      const scope = this.scopes.get(key);
      if (scope?.accountId === accountId) {
        this.entries.delete(key);
      }
    }
  }

  clearAll(): void {
    this.globalEpoch += 1;
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}
