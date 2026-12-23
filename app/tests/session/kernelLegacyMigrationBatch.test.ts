/**
 * 阶段 P3：旧会话目录批量迁移预检/执行测试。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { migrateLegacyMessagesToKernel } from '@modules/session/kernel/LegacyMessagesMigration';
import {
  inventoryLegacySessions,
  migrateLegacySessionsBatch,
} from '@modules/session/kernel/LegacyMigrationBatch';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-migration-batch-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  while (roots.length > 0) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  }
});

const cleanLines = [
  JSON.stringify({
    id: 'u1',
    role: 'user',
    content: 'hello',
    timestamp: 1700000000001,
  }),
  JSON.stringify({
    id: 'a1',
    role: 'assistant',
    content: 'world',
    timestamp: 1700000000002,
  }),
];

function setupLegacy(root: string) {
  const legacyDir = join(root, 'legacy');
  mkdirSync(join(legacyDir, 's-ready'), { recursive: true });
  writeFileSync(
    join(legacyDir, 's-ready', 'messages.jsonl'),
    `${cleanLines.join('\n')}\n`,
    'utf-8'
  );
  mkdirSync(join(legacyDir, 's-lossy'), { recursive: true });
  writeFileSync(
    join(legacyDir, 's-lossy', 'messages.jsonl'),
    `${cleanLines[0]}\n{bad\n`,
    'utf-8'
  );
  mkdirSync(join(legacyDir, 's-empty'), { recursive: true });
  writeFileSync(join(legacyDir, 's-empty', 'messages.jsonl'), '\n', 'utf-8');
  mkdirSync(join(legacyDir, 's-existing'), { recursive: true });
  writeFileSync(
    join(legacyDir, 's-existing', 'messages.jsonl'),
    `${cleanLines.join('\n')}\n`,
    'utf-8'
  );
  mkdirSync(join(legacyDir, '.hidden'), { recursive: true });
  mkdirSync(join(legacyDir, 'pid'), { recursive: true });
  writeFileSync(join(legacyDir, 'pid', 's-ready.pid'), '123', 'utf-8');
  return legacyDir;
}

describe('批量迁移预检与执行（P3）', () => {
  test('只读预检：分类 ready/lossy/already-migrated/empty，且不创建内核目录', async () => {
    const root = newRoot();
    const legacyDir = setupLegacy(root);
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    await migrateLegacyMessagesToKernel({
      legacyFilePath: join(legacyDir, 's-existing', 'messages.jsonl'),
      sessionId: 's-existing',
      port,
    });

    const report = await inventoryLegacySessions({
      legacySessionsDir: legacyDir,
      port,
    });
    expect(report.total).toBe(4);
    expect(report.ready).toBe(2);
    expect(report.alreadyMigrated).toBe(1);
    expect(report.empty).toBe(1);
    expect(report.lossy).toBe(1);
    const byId = Object.fromEntries(report.items.map((i) => [i.sessionId, i]));
    expect(byId['s-ready'].status).toBe('ready');
    expect(byId['s-ready'].estimatedLossy).toBe(false);
    expect(byId['s-lossy'].estimatedLossy).toBe(true);
    expect(byId['s-existing'].status).toBe('already-migrated');
    expect(byId['s-existing'].existingKernelEvents).toBeGreaterThan(0);
    expect(byId['s-empty'].status).toBe('empty');

    // 预检不得为未迁移会话创建内核目录
    const kernelList = await port.list();
    expect(kernelList.map((s) => s.sessionId)).toEqual(['s-existing']);
  });

  test('dry-run 不写入；execute 迁移 ready 并汇总 lossy/skipped', async () => {
    const root = newRoot();
    const legacyDir = setupLegacy(root);
    const port = new JsonlSessionPersistence(join(root, 'kernel'));

    const dry = await migrateLegacySessionsBatch({
      legacySessionsDir: legacyDir,
      port,
      execute: false,
    });
    expect(dry.execute).toBe(false);
    expect(dry.wouldMigrate).toBe(3);
    expect(dry.migrated).toBe(0);
    expect(dry.lossy).toBe(1);
    expect(await port.list()).toEqual([]);

    const run = await migrateLegacySessionsBatch({
      legacySessionsDir: legacyDir,
      port,
      execute: true,
    });
    expect(run.execute).toBe(true);
    expect(run.migrated).toBe(3);
    expect(run.failed).toBe(0);
    expect(run.skippedExisting).toBe(0);
    expect(run.lossy).toBe(1);
    const list = await port.list();
    expect(list.map((s) => s.sessionId)).toEqual([
      's-existing',
      's-lossy',
      's-ready',
    ]);

    const again = await migrateLegacySessionsBatch({
      legacySessionsDir: legacyDir,
      port,
      execute: true,
    });
    expect(again.migrated).toBe(0);
    expect(again.skippedExisting).toBe(3);
  });

  test('不存在的旧目录返回空报告', async () => {
    const root = newRoot();
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    const report = await inventoryLegacySessions({
      legacySessionsDir: join(root, 'no-such-dir'),
      port,
    });
    expect(report.total).toBe(0);
    expect(report.items).toEqual([]);
  });
});
