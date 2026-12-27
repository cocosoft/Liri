/**
 * GitHub #1123：deleteMemoryFile 只删除目标 file 的索引条目，不误删钩子提及文件名的其它条目。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deleteMemoryFile } from '@openliri/infra/memory/services/MemoryFileService';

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

describe('deleteMemoryFile 索引精度（#1123）', () => {
  it('钩子提及被删文件名时不误删其它条目', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-delete-index-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'pref.md'), '# pref\n');
    writeFileSync(join(dir, 'other.md'), '# other\n');
    writeFileSync(
      join(dir, 'MEMORY.md'),
      [
        '- [Other](other.md) — see (pref.md)',
        '- [Pref](pref.md) — hook',
        '',
      ].join('\n'),
      'utf-8'
    );

    await deleteMemoryFile(dir, 'pref.md');
    const index = readFileSync(join(dir, 'MEMORY.md'), 'utf-8');
    expect(index).toContain('- [Other](other.md) — see (pref.md)');
    expect(index).not.toContain('- [Pref](pref.md)');
  });
});
