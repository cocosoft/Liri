import { join } from 'path';
import { resolveScopedDataDir } from '@openliri/infra/environment';
import {
  getRequestPrincipal,
  isLocalPrincipal,
  principalKeyOf,
} from '@openliri/kernel/identity/requestScope';
import { registerScopedResource } from '@openliri/kernel/identity/scopedResources';
import { SessionLogPersistentCache } from '@modules/session';

const caches = new Map<string, SessionLogPersistentCache<unknown>>();

/**
 * 2026-12-25：HTTP 读接口共享的磁盘投影缓存（随 scoped data dir 分区）。
 * 2026-12-30（issue #2451）：按 `<tenant>:<user>` 分桶，不能在首个请求上
 * 固定成全局单例（否则后续身份复用前者的 cache 路径/内存态）。
 */
export function getSessionProjectionPersistentCache<
  T,
>(): SessionLogPersistentCache<T> {
  const principal = getRequestPrincipal();
  const key = principalKeyOf(principal);
  const existing = caches.get(key);
  if (existing) return existing as SessionLogPersistentCache<T>;

  const cache = new SessionLogPersistentCache<unknown>(
    join(resolveScopedDataDir(principal), 'session-kernel', 'projection-cache')
  );
  caches.set(key, cache);
  if (!isLocalPrincipal(principal)) {
    registerScopedResource(key, () => {
      caches.delete(key);
    });
  }
  return cache as SessionLogPersistentCache<T>;
}

/** 2026-12-25：会话删除后清理派生投影缓存（不触碰事件事实源） */
export async function clearSessionProjectionCache(
  sessionId: string
): Promise<void> {
  const cache = getSessionProjectionPersistentCache<unknown>();
  await cache.removeSession(sessionId);
  // 全局事件索引快照覆盖多会话；任一会话删除即失效，下次查询重建
  await cache.removeSession('__global__');
}
