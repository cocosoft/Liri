/**
 * GitHub #818：updateMemoryIndex 对无钩子旧条目也应更新钩子。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { updateMemoryIndex } from '@openliri/infra/memory/services/MemoryFileService';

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

describe('updateMemoryIndex 无钩子旧条目（#818）', () => {
  it('旧条目无钩子时更新为带钩子且不重复', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-index-hook-'));
    dirs.push(dir);
    const indexPath = join(dir, 'MEMORY.md');
    writeFileSync(indexPath, '# Memory Index\n\n- [Title](file.md)\n', 'utf-8');

    await updateMemoryIndex(dir, 'Title', 'file.md', 'new hook');
    const content = readFileSync(indexPath, 'utf-8');
    expect(content).toContain('- [Title](file.md) — new hook');
    expect(content.match(/\[Title\]\(file\.md\)/g)?.length).toBe(1);
  });
});
