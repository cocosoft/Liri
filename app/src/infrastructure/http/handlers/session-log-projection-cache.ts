import { join } from 'path';
import { resolveScopedDataDir } from '@openliri/infra/environment';
import { SessionLogPersistentCache } from '@modules/session';

let sharedCache: SessionLogPersistentCache<unknown> | null = null;

/** 2026-12-25：HTTP 读接口共享的磁盘投影缓存（随 scoped data dir 分区） */
export function getSessionProjectionPersistentCache<
  T,
>(): SessionLogPersistentCache<T> {
  if (!sharedCache) {
    sharedCache = new SessionLogPersistentCache<unknown>(
      join(resolveScopedDataDir(), 'session-kernel', 'projection-cache')
    );
  }
  return sharedCache as SessionLogPersistentCache<T>;
}

/** 2026-12-25：会话删除后清理派生投影缓存（不触碰事件事实源） */
export async function clearSessionProjectionCache(
  sessionId: string
): Promise<void> {
  await getSessionProjectionPersistentCache<unknown>().removeSession(sessionId);
}
