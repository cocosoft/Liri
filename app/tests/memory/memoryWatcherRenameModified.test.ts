/**
 * GitHub #1243：rename 事件覆盖已知文件且 mtime 变化应报告 modified。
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
import type { MemoryFileChangeEvent } from '@openliri/infra/memory/scanners/MemoryWatcher';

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

describe('MemoryWatcher rename 覆盖分类（#1243）', () => {
  it('已知文件 mtime 变化时发出 modified 而非 renamed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-watcher-rename-'));
    dirs.push(dir);
    const filePath = join(dir, 'm.md');
    writeFileSync(filePath, 'v1');
    const watcher = new MemoryWatcher({ memoryDir: dir });
    const events: MemoryFileChangeEvent[] = [];
    watcher.addListener((event) => events.push(event));
    await watcher.rescan();
    events.length = 0;

    writeFileSync(filePath, 'v2 changed');
    const future = new Date(Date.now() + 10_000);
    utimesSync(filePath, future, future);
    await (
      watcher as unknown as {
        handleFileEvent(
          eventType: 'rename' | 'change',
          filename: string
        ): Promise<void>;
      }
    ).handleFileEvent('rename', 'm.md');

    expect(events.map((e) => e.type)).toEqual(['modified']);
    expect(events[0]?.oldFilePath).toBeUndefined();
  });
});
