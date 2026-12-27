/**
 * MemoryWatcher.rescan 变更汇总：modified/deleted 各一条，不把删除文件报 added。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryWatcher } from '@openliri/infra/memory/scanners/MemoryWatcher';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('MemoryWatcher.rescan 变更汇总（#1226）', () => {
  it('修改 a.md 并删除 b.md 返回 a=modified、b=deleted 各一条且无 added', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-watcher-rescan-'));
    dirs.push(dir);
    const aPath = join(dir, 'a.md');
    const bPath = join(dir, 'b.md');
    writeFileSync(aPath, 'a');
    writeFileSync(bPath, 'b');

    const watcher = new MemoryWatcher({ memoryDir: dir });
    await watcher.rescan();

    writeFileSync(aPath, 'a changed');
    const future = new Date(Date.now() + 10_000);
    utimesSync(aPath, future, future);
    rmSync(bPath);

    const changes = await watcher.rescan();
    const aEvents = changes.filter((e) => e.fileName === 'a.md');
    const bEvents = changes.filter((e) => e.fileName === 'b.md');
    expect(aEvents.map((e) => e.type)).toEqual(['modified']);
    expect(bEvents.map((e) => e.type)).toEqual(['deleted']);
    expect(changes.some((e) => e.type === 'added')).toBe(false);
  });
});
