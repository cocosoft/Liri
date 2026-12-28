/**
 * GitHub #657：冷存储文件非数组/含非法条目时回退/过滤，不崩溃。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ColdStorage } from '@modules/dream/ColdStorage';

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

describe('ColdStorage 损坏形状容错（#657）', () => {
  it('非数组 JSON 回退空数组，archive 可重建；数组内非法条目被过滤', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dream-cold-shape-'));
    dirs.push(dir);
    const storagePath = join(dir, 'cold_memories.json');
    writeFileSync(storagePath, '{}');
    const storage = new ColdStorage(storagePath);

    expect(await storage.getArchivedIds()).toEqual(new Set());
    expect(await storage.count()).toBe(0);

    const now = new Date();
    await storage.archive({
      id: 'm1',
      content: 'cold content',
      metadata: { type: 'reference' },
      createdAt: now,
      updatedAt: now,
    });
    expect(await storage.getArchivedIds()).toEqual(new Set(['m1']));

    writeFileSync(
      storagePath,
      JSON.stringify([
        null,
        1,
        { id: 'ok', content: 'c' },
        { id: 'ok2', content: 'c2' },
      ])
    );
    expect(await storage.getArchivedIds()).toEqual(new Set(['ok', 'ok2']));
  });
});
