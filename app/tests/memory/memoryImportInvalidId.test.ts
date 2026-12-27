/**
 * GitHub #763：importMemoryFromMarkdown 非字符串/空白 frontmatter id 回退生成。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

describe('importMemoryFromMarkdown id 类型校验（#763）', () => {
  it('数字 id / 空白 id 回退生成字符串 id 且可读回', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-import-id-'));
    dirs.push(root);

    for (const idLine of ['id: 123', 'id: "   "']) {
      const file = join(
        root,
        `bad-id-${idLine.includes('123') ? 'num' : 'blank'}.md`
      );
      writeFileSync(
        file,
        `---\n${idLine}\nname: Imported\ntype: reference\n---\nbody content\n`,
        'utf-8'
      );
      const manager = new MemoryManagerImpl(join(root, 'memory'));
      const id = await manager.importMemoryFromMarkdown(file);
      expect(typeof id).toBe('string');
      expect(id.length).toBeGreaterThan(0);
      const all = await manager.getAllMemories();
      const found = all.find((m) => m.id === id);
      expect(found).toBeDefined();
      expect(found?.content).toBe('body content');
    }
  });
});
