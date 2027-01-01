/** Issue #2869：FileCheckpointStorage 按 principal 分区，跨身份不可读取/覆盖/删除检查点。 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileCheckpointStorage } from '@modules/session';
import type { SessionCheckpoint } from '@modules/session/types/checkpoint';
import { DataSessionStatus } from '@modules/session/types/session';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope.js';
import type { Principal } from '@openliri/kernel/identity/principal';

const ALICE: Principal = { tenantId: 'acme', userId: 'alice', roles: ['user'] };
const BOB: Principal = { tenantId: 'acme', userId: 'bob', roles: ['user'] };
const prevDataDir = process.env.LIRI_DATA_DIR;
let dataDir = '';

const cp = (id: string, sessionId: string): SessionCheckpoint => ({
  id,
  sessionId,
  label: 'cp',
  createdAt: 1,
  messages: [{ id: 'm1', role: 'user', content: 'secret' } as never],
  metadata: { title: 'cp' } as never,
  state: DataSessionStatus.IDLE,
  tokenCount: 0,
  autoCreated: false,
});

beforeEach(async () => {
  dataDir = await fs.mkdtemp(join(tmpdir(), 'liri-cp-scope-'));
  process.env.LIRI_DATA_DIR = dataDir;
});

afterAll(async () => {
  if (prevDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = prevDataDir;
  if (dataDir) await fs.rm(dataDir, { recursive: true, force: true });
});

describe('FileCheckpointStorage 租户隔离（#2869）', () => {
  test('租户 A 的检查点落 scoped 目录，B 无法 load/list/delete', async () => {
    const storage = new FileCheckpointStorage();
    await runWithPrincipal(ALICE, () =>
      storage.saveCheckpoint(cp('cp-a', 's-shared'))
    );
    const dirAlice = await runWithPrincipal(ALICE, async () =>
      storage.getStorageDir()
    );
    const dirBob = await runWithPrincipal(BOB, async () =>
      storage.getStorageDir()
    );
    expect(dirAlice).not.toBe(dirBob);
    expect(dirAlice).toContain(join('tenants', 'acme', 'users', 'alice'));
    expect(
      await runWithPrincipal(BOB, () => storage.loadCheckpoint('cp-a'))
    ).toBeNull();
    expect(
      await runWithPrincipal(BOB, () => storage.loadCheckpoints('s-shared'))
    ).toEqual([]);
    await runWithPrincipal(BOB, () => storage.deleteCheckpoint('cp-a'));
    expect(
      (
        await runWithPrincipal(ALICE, () =>
          storage.loadCheckpoint('cp-a')
        )
      )?.id
    ).toBe('cp-a');
    // Alice 目录下存在检查点文件，Bob 目录无该文件
    const filesAlice = await fs.readdir(dirAlice);
    expect(filesAlice.some((f) => f.includes('cp-a'))).toBe(true);
    const filesBob = await fs.readdir(dirBob).catch(() => []);
    expect(filesBob.some((f) => f.includes('cp-a'))).toBe(false);
  });
});
