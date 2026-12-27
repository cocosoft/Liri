/**
 * GitHub #1232：轮询/rescan 应用 ignorePatterns，MEMORY.md 变更不产生记忆事件。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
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

describe('MemoryWatcher ignorePatterns（#1232）', () => {
  it('MEMORY.md 变化被忽略，a.md 变化正常返回 modified', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-watcher-ignore-'));
    dirs.push(dir);
    const aPath = join(dir, 'a.md');
    const indexPath = join(dir, 'MEMORY.md');
    writeFileSync(aPath, 'a');
    writeFileSync(indexPath, '# index');

    const watcher = new MemoryWatcher({ memoryDir: dir });
    await watcher.rescan();

    writeFileSync(indexPath, '# index changed');
    let future = new Date(Date.now() + 10_000);
    utimesSync(indexPath, future, future);
    expect(await watcher.rescan()).toEqual([]);

    writeFileSync(aPath, 'a changed');
    future = new Date(Date.now() + 20_000);
    utimesSync(aPath, future, future);
    const changes = await watcher.rescan();
    expect(changes.map((e) => `${e.fileName}:${e.type}`)).toEqual([
      'a.md:modified',
    ]);
  });
});
