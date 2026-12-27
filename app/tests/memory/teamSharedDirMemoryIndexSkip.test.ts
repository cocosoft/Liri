/**
 * GitHub #429：团队共享目录同步排除 MEMORY.md（索引文件不当团队记忆同步）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  pullTeamMemoriesFromSharedDir,
  pushTeamMemoriesToSharedDir,
} from '@openliri/infra/memory/services/TeamMemorySharedDirSync';

const dirs: string[] = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function memFile(id: string, body: string): string {
  return `---\nid: ${id}\nname: ${id}\ntype: reference\n---\n${body}\n`;
}

afterEach(() => {
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('共享目录同步排除 MEMORY.md（#429）', () => {
  it('pull 跳过共享目录 MEMORY.md，只导入普通记忆', async () => {
    const root = makeDir('team-shared-skip-pull-');
    const sharedDir = join(root, 'shared');
    const localDir = join(root, 'local');
    mkdirSync(sharedDir, { recursive: true });
    writeFileSync(join(sharedDir, 'MEMORY.md'), '# Memory Index\n');
    writeFileSync(join(sharedDir, 'm1.md'), memFile('m1', 'body one'));

    const report = await pullTeamMemoriesFromSharedDir({
      sharedDir,
      localDir,
    });

    expect(report.scanned).toBe(1);
    expect(report.imported).toBe(1);
    expect(existsSync(join(localDir, 'm1.md'))).toBe(true);
    expect(existsSync(join(localDir, 'MEMORY.md'))).toBe(false);
  });

  it('push 跳过本地 MEMORY.md，不上传到共享目录', async () => {
    const root = makeDir('team-shared-skip-push-');
    const localDir = join(root, 'local');
    const sharedDir = join(root, 'shared');
    mkdirSync(localDir, { recursive: true });
    writeFileSync(join(localDir, 'MEMORY.md'), '# Memory Index\n');
    writeFileSync(join(localDir, 'm2.md'), memFile('m2', 'body two'));

    const report = await pushTeamMemoriesToSharedDir({
      localDir,
      sharedDir,
    });

    expect(report.scanned).toBe(1);
    expect(report.uploaded).toBe(1);
    expect(existsSync(join(sharedDir, 'm2.md'))).toBe(true);
    expect(existsSync(join(sharedDir, 'MEMORY.md'))).toBe(false);
  });
});
