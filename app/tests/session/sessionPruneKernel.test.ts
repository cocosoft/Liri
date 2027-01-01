import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionGateway } from '@modules/session';

const prevDataDir = process.env.LIRI_DATA_DIR;
const DAY = 24 * 60 * 60 * 1000;
const roots: string[] = [];

afterEach(() => {
  if (prevDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = prevDataDir;
  while (roots.length > 0) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  }
});

describe('#2915 生产工厂装配 SessionPruner 且走统一内核清理', () => {
  test('createSessionGateway().pruneNow 可执行并调用 kernel trashSession', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'prune-kernel-'));
    roots.push(dataDir);
    process.env.LIRI_DATA_DIR = dataDir;
    const trashed: string[] = [];
    const gateway = createSessionGateway({
      kernelRead: {
        trashSession: async (id) => {
          trashed.push(id);
        },
      },
    });
    const old = Date.now() - 40 * DAY;
    const created = await gateway.createSession({ title: 'old kernel session' });
    await gateway.updateSession(
      { ...created, updatedAt: old, lastActivityAt: old },
      { touch: false }
    );
    const result = await gateway.pruneNow();
    expect(result).not.toBeNull();
    expect(result?.deletedIds).toContain(created.id);
    expect(trashed).toContain(created.id);
    expect(await gateway.getSession(created.id)).toBeNull();
    await gateway.close();
  });
});
