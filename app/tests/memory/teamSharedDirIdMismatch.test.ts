/**
 * GitHub #438：共享目录同步以文件名为同步主键，frontmatter id 不一致不产生改名/重复文件。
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

const mismatched = `---\nid: stale\ntype: reference\n---\nbody\n`;

afterEach(() => {
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('共享目录同步主键统一为文件名（#438）', () => {
  it('pull 使用 basename 写入本地，不产生 stale.md', async () => {
    const root = makeDir('team-shared-id-pull-');
    const sharedDir = join(root, 'shared');
    const localDir = join(root, 'local');
    mkdirSync(sharedDir, { recursive: true });
    writeFileSync(join(sharedDir, 'renamed.md'), mismatched);

    const report = await pullTeamMemoriesFromSharedDir({ sharedDir, localDir });

    expect(report.imported).toBe(1);
    expect(existsSync(join(localDir, 'renamed.md'))).toBe(true);
    expect(existsSync(join(localDir, 'stale.md'))).toBe(false);
  });

  it('push 使用 basename 上传，不产生 stale.md', async () => {
    const root = makeDir('team-shared-id-push-');
    const localDir = join(root, 'local');
    const sharedDir = join(root, 'shared');
    mkdirSync(localDir, { recursive: true });
    writeFileSync(join(localDir, 'renamed.md'), mismatched);

    const report = await pushTeamMemoriesToSharedDir({ localDir, sharedDir });

    expect(report.uploaded).toBe(1);
    expect(existsSync(join(sharedDir, 'renamed.md'))).toBe(true);
    expect(existsSync(join(sharedDir, 'stale.md'))).toBe(false);
  });
});
