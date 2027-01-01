/**
 * PERM-6 领域路径范围边界：DirectoryScopeRestriction 必须按真实路径拒绝
 * 指向 allowedDirs 之外的符号链接 / junction，并保持相邻前缀隔离。
 */
import { afterAll, describe, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

import { DirectoryScopeRestriction } from '../../../packages/infra/src/security/bash/DirectoryScopeRestriction';

const root = mkdtempSync(join(tmpdir(), 'directory-scope-boundary-'));
const allowedDir = join(root, 'allowed');
const outsideDir = join(root, 'outside');
const linkDir = join(allowedDir, 'link-outside');

mkdirSync(allowedDir, { recursive: true });
mkdirSync(outsideDir, { recursive: true });
writeFileSync(join(outsideDir, 'secret.txt'), 'secret');
symlinkSync(
  outsideDir,
  linkDir,
  process.platform === 'win32' ? 'junction' : 'dir'
);

afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

function createRestriction(): DirectoryScopeRestriction {
  const restriction = new DirectoryScopeRestriction();
  restriction.updateConfig({
    allowedDirs: [allowedDir],
    denyDirs: [],
    enableSymlinkCheck: true,
    enableTraversalCheck: true,
    enableWriteScope: false,
    maxDepth: 0,
  });
  return restriction;
}

describe('DirectoryScopeRestriction 领域边界（PERM-6）', () => {
  test('allowedDirs 内指向范围外的 junction 路径被拒绝', () => {
    const restriction = createRestriction();
    const result = restriction.validatePath(join(linkDir, 'secret.txt'));

    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('符号链接');
  });

  test('allowedDirs 内真实路径允许，相邻前缀目录拒绝', () => {
    const restriction = createRestriction();

    expect(
      restriction.validatePath(join(allowedDir, 'normal.txt')).allowed
    ).toBe(true);
    expect(
      restriction.validatePath(`${allowedDir}-evil${sep}file.txt`).allowed
    ).toBe(false);
  });
});
