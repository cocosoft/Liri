/**
 * resolveGitDir 缓存失效回归（issue #2604）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  clearResolveGitDirCache,
  resolveGitDir,
} from '@openliri/infra/utils/git/GitFilesystem';

const dirs: string[] = [];

afterEach(() => {
  clearResolveGitDirCache();
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

describe('resolveGitDir 缓存失效（issue #2604）', () => {
  it('先查询非 git → git init 后可识别；移除 .git 后回到 null', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'git-resolve-cache-'));
    dirs.push(repo);
    clearResolveGitDirCache();

    expect(await resolveGitDir(repo)).toBeNull();

    execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore' });
    expect(await resolveGitDir(repo)).toBe(resolve(join(repo, '.git')));

    rmSync(join(repo, '.git'), { recursive: true, force: true });
    expect(await resolveGitDir(repo)).toBeNull();
  });
});
