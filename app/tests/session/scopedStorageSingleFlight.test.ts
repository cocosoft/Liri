/**
 * P1-13：ScopedStorageRegistry 首次并发访问必须单飞（同一 principal 只建一个存储实例）。
 * 否则两个实例各自缓存索引，后写入胜出，先创建会话在重启前不可见。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Principal } from '@openliri/kernel/identity/principal';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope';
import { ScopedStorageRegistry } from '@modules/session/gateway/ScopedStorageRegistry';

const ALICE: Principal = { tenantId: 'acme', userId: 'alice', roles: ['user'] };
let dataDir: string;

afterEach(() => {
  delete process.env.LIRI_DATA_DIR;
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

describe('ScopedStorageRegistry 并发初始化单飞', () => {
  it('同一身份并发首次访问返回同一个存储实例', async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'scoped-reg-'));
    process.env.LIRI_DATA_DIR = dataDir;
    const shared = {} as never;
    const registry = new ScopedStorageRegistry(shared);

    const [a, b] = await runWithPrincipal(ALICE, () =>
      Promise.all([
        registry.forCurrentPrincipal(),
        registry.forCurrentPrincipal(),
      ])
    );
    expect(a).toBe(b);
    await registry.forgetScopedForTenant('acme:');
  });
});
