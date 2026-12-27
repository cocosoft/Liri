/**
 * GitHub #719：deleteMemoryFile unlink 非 ENOENT 失败时不删除索引项。
 */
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

describe('deleteMemoryFile 删除错误处理（#719）', () => {
  it('unlink 非 ENOENT 失败时 reject 且索引条目保留', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-file-delete-err-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'locked.md'));
    writeFileSync(
      join(dir, 'MEMORY.md'),
      '# Memory Index\n\n- [Locked](locked.md) — hook\n',
      'utf-8'
    );

    await expect(deleteMemoryFile(dir, 'locked.md')).rejects.toThrow();
    expect(readFileSync(join(dir, 'MEMORY.md'), 'utf-8')).toContain(
      'locked.md'
    );
  });

  it('正常文件删除同时移除文件与索引项', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-file-delete-ok-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'ok.md'), '---\nname: OK\n---\nbody\n', 'utf-8');
    writeFileSync(
      join(dir, 'MEMORY.md'),
      '# Memory Index\n\n- [OK](ok.md) — hook\n- [Keep](keep.md) — keep\n',
      'utf-8'
    );

    await deleteMemoryFile(dir, 'ok.md');
    expect(existsSync(join(dir, 'ok.md'))).toBe(false);
    const index = readFileSync(join(dir, 'MEMORY.md'), 'utf-8');
    expect(index).not.toContain('(ok.md)');
    expect(index).toContain('(keep.md)');
  });
});
