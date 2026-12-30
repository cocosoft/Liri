/**
 * issue #2451：会话投影缓存不能是进程级单例。
 *
 * 同一进程内不同 `<tenant>:<user>` 请求必须拿到各自 scoped data dir 下的缓存实例；
 * 同一身份重复取用仍复用同一实例。
 */
import { describe, expect, it } from 'bun:test';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope';
import { getSessionProjectionPersistentCache } from '../../src/infrastructure/http/handlers/session-log-projection-cache';

function cacheFor(tenantId: string, userId: string) {
  const principal = { tenantId, userId, roles: ['user'] };
  return runWithPrincipal(principal, () =>
    getSessionProjectionPersistentCache<unknown>()
  );
}

describe('session projection cache scope', () => {
  it('不同身份不共享缓存实例，同一身份复用', () => {
    const alice = cacheFor('tenant-a', 'alice');
    const bob = cacheFor('tenant-a', 'bob');
    const aliceAgain = cacheFor('tenant-a', 'alice');

    expect(alice).not.toBe(bob);
    expect(aliceAgain).toBe(alice);
  });
});
