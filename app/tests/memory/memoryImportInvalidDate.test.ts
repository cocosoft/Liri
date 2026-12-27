/**
 * GitHub #413：导入 Markdown 非法日期回退有效 Date，异步 flush 不抛错。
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

describe('importMemoryFromMarkdown 非法日期回退（#413）', () => {
  it('非法 createdAt/updatedAt/verifiedAt/expiresAt/testedAt 导入成功且落盘可读', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-import-date-'));
    dirs.push(root);
    const importDir = join(root, 'imports');
    mkdirSync(importDir, { recursive: true });
    const markdownPath = join(importDir, 'bad-date.md');
    writeFileSync(
      markdownPath,
      [
        '---',
        'name: Bad Date',
        'type: user_fact',
        'createdAt: not-a-date',
        'updatedAt: also-bad',
        'expiresAt: nope',
        'verifiedAt: nope',
        'ruleNote:',
        '  rule: test rule',
        '  testedAt: nope',
        '---',
        'body content',
      ].join('\n'),
      'utf-8'
    );
    const manager = new MemoryManagerImpl(join(root, 'memory'));

    const id = await manager.importMemoryFromMarkdown(markdownPath);
    const all = await manager.getAllMemories();
    const imported = all.find((m) => m.id === id);

    expect(imported).toBeDefined();
    expect(Number.isNaN(imported!.createdAt.getTime())).toBe(false);
    expect(Number.isNaN(imported!.updatedAt.getTime())).toBe(false);
    expect(Number.isNaN(imported!.metadata.createdAt.getTime())).toBe(false);
    expect(imported!.metadata.expiresAt).toBeUndefined();
    expect(imported!.metadata.verifiedAt).toBeUndefined();
    expect(imported!.metadata.ruleNote?.testedAt).toBeUndefined();
  });
});
