import { afterEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  collectKnownSessionIds,
  pruneOrphanFtsShards,
} from '../../../packages/service/src/session/maintenance/FTSIndexMaintenance';
import { FTSIndexStore } from '../../../packages/service/src/session/persistence/FTSIndexStore';

const dirs: string[] = [];
function newDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-fts-maint-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeIndex(): {
  root: string;
  indexDir: string;
  sessionsDir: string;
  kernelDir: string;
  store: FTSIndexStore;
} {
  const root = newDir();
  const indexDir = join(root, 'fts-index');
  const sessionsDir = join(root, 'sessions');
  const kernelDir = join(root, 'session-kernel');
  mkdirSync(join(sessionsDir, 'partitionA', 'session_known'), {
    recursive: true,
  });
  mkdirSync(join(sessionsDir, 'partitionA', '.trash', 'session_trash'), {
    recursive: true,
  });
  mkdirSync(join(kernelDir, 's_kernel_known'), { recursive: true });
  mkdirSync(indexDir, { recursive: true });
  const store = new FTSIndexStore(indexDir);
  return { root, indexDir, sessionsDir, kernelDir, store };
}

describe('FTS 孤儿分片清理（Phase 8 存储治理）', () => {
  it('collectKnownSessionIds 识别 sessions 分区与 kernel s_ 前缀，忽略 .trash', async () => {
    const { sessionsDir, kernelDir } = makeIndex();
    const known = await collectKnownSessionIds({ sessionsDir, kernelDir });
    expect([...known].sort()).toEqual(['kernel_known', 'session_known']);
  });

  it('dryRun 不删除；真实清理删除孤儿文件与 manifest 条目，保护 __ 占位项', async () => {
    const { indexDir, sessionsDir, kernelDir, store } = makeIndex();
    const shardEntry = {
      docCount: 1,
      contentLength: 10,
      termCount: 2,
      bytes: 20,
    };
    await store.writeManifest({
      version: 1,
      totalLength: 40,
      shards: {
        session_known: { ...shardEntry },
        kernel_known: { ...shardEntry },
        session_orphan: { ...shardEntry },
        __nope__: { ...shardEntry },
      },
    });
    const orphanPath = store.shardPath('session_orphan');
    mkdirSync(join(indexDir, 'shards'), { recursive: true });
    writeFileSync(orphanPath, 'x'.repeat(100));
    writeFileSync(store.shardPath('session_known'), '{}');

    const dry = await pruneOrphanFtsShards({
      indexDir,
      sessionsDir,
      kernelDir,
      dryRun: true,
    });
    expect(dry.removedIds).toEqual(['session_orphan']);
    expect(dry.removedBytes).toBe(100);
    expect(existsSync(orphanPath)).toBe(true);

    const real = await pruneOrphanFtsShards({
      indexDir,
      sessionsDir,
      kernelDir,
    });
    expect(real.removedIds).toEqual(['session_orphan']);
    expect(real.removedCount).toBe(1);
    expect(real.protectedIds).toEqual(['__nope__']);
    expect(real.keptCount).toBe(3);
    expect(existsSync(orphanPath)).toBe(false);
    const manifest = JSON.parse(
      readFileSync(join(indexDir, 'manifest.json'), 'utf-8')
    ) as { shards: Record<string, unknown> };
    expect(Object.keys(manifest.shards).sort()).toEqual([
      '__nope__',
      'kernel_known',
      'session_known',
    ]);
  });

  it('manifest 缺失时安全返回错误不抛异常', async () => {
    const root = newDir();
    const result = await pruneOrphanFtsShards({
      indexDir: join(root, 'missing-index'),
      sessionsDir: join(root, 'missing-sessions'),
      kernelDir: join(root, 'missing-kernel'),
    });
    expect(result.removedCount).toBe(0);
  });
});
