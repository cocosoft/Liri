/**
 * issue #2451：会话投影缓存不能是进程级单例。
 *
 * 同一进程内不同 `<tenant>:<user>` 请求必须拿到各自 scoped data dir 下的缓存实例；
 * 同一身份重复取用仍复用同一实例。
 */
import { describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Principal } from '@openliri/kernel/identity/principal';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope';
import { resolveScopedDataDir } from '@openliri/infra/environment';
import { getSessionProjectionPersistentCache } from '../../src/infrastructure/http/handlers/session-log-projection-cache';

const ALICE: Principal = {
  tenantId: 'tenant-a',
  userId: 'alice',
  roles: ['user'],
};
const BOB: Principal = { tenantId: 'tenant-a', userId: 'bob', roles: ['user'] };

function cacheFor(principal: Principal) {
  return runWithPrincipal(principal, () =>
    getSessionProjectionPersistentCache<unknown>()
  );
}

function projectionDir(principal: Principal): string {
  return join(
    resolveScopedDataDir(principal),
    'session-kernel',
    'projection-cache'
  );
}

describe('session projection cache scope', () => {
  it('不同身份不共享缓存实例，同一身份复用', () => {
    const alice = cacheFor(ALICE);
    const bob = cacheFor(BOB);
    const aliceAgain = cacheFor(ALICE);

    expect(alice).not.toBe(bob);
    expect(aliceAgain).toBe(alice);
  });

  it('落盘文件按身份分区（不写进他人 scoped 目录）', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'projection-cache-scope-'));
    const prev = process.env.LIRI_DATA_DIR;
    process.env.LIRI_DATA_DIR = dataRoot;
    try {
      // 模块级 Map 按 principal 复用实例 ⇒ 这里用新身份，确保在临时数据根下构造
      const ann: Principal = {
        tenantId: 'tenant-b',
        userId: 'ann',
        roles: ['user'],
      };
      const ben: Principal = {
        tenantId: 'tenant-b',
        userId: 'ben',
        roles: ['user'],
      };
      const identity = {
        sessionId: 's1',
        generation: 'g1',
        lastSeq: 1,
        eventCount: 1,
      };
      await cacheFor(ann).set('projection', identity, { ok: true });

      const annDir = projectionDir(ann);
      expect(
        readdirSync(annDir).some((n) => n.startsWith('s1.projection.'))
      ).toBe(true);
      const benFiles = existsSync(projectionDir(ben))
        ? readdirSync(projectionDir(ben))
        : [];
      expect(benFiles.some((n) => n.startsWith('s1.projection.'))).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.LIRI_DATA_DIR;
      else process.env.LIRI_DATA_DIR = prev;
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });
});
