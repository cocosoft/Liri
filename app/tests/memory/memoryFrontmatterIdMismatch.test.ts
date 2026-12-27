/**
 * GitHub #403：frontmatter id 与文件名不一致时以文件名为准，不产生幽灵索引/重复文件。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
import { MemoryScannerImpl } from '@openliri/infra/memory/scanners/MemoryScanner';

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

describe('frontmatter id 不一致规范化（#403）', () => {
  it('scanner/store/manager 均以文件名 id 为准，更新后不产生 stale-id 文件', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-id-mismatch-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'global'), { recursive: true });
    writeFileSync(
      join(dir, 'global', 'renamed-note.md'),
      '---\nid: stale-id\nname: Renamed\ntype: user_fact\n---\nmismatch content\n',
      'utf-8'
    );

    const scanned = await new MemoryScannerImpl().scan(dir);
    expect(scanned.map((m) => m.id)).toEqual(['renamed-note']);

    const manager = new MemoryManagerImpl(dir);
    const read = await manager.getMemory('renamed-note');
    expect(read?.id).toBe('renamed-note');

    const updated = await manager.updateMemory('renamed-note', {
      content: 'updated mismatch content',
    });
    expect(updated.id).toBe('renamed-note');

    const all = await manager.getAllMemories();
    expect(all).toHaveLength(1);
    expect(all[0].id).toBe('renamed-note');
    expect(all[0].content).toBe('updated mismatch content');

    const files = await import('node:fs/promises').then((fs) =>
      fs.readdir(join(dir, 'global'))
    );
    expect(files).toContain('renamed-note.md');
    expect(files).not.toContain('stale-id.md');
  });
});
