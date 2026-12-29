/**
 * issue #1883：GitDetector 只把真实可识别的仓库当作 Git 仓库，
 * 且 git status 失败时不得把空输出回落为 `(clean)`。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { clearGitCache, getGitInfo } from '../../src/context/GitDetector';

const dirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  clearGitCache();
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响断言 */
    }
  }
});

describe('GitDetector：无效仓库不得误报为 clean（#1883）', () => {
  it('伪造 .git 文件 ⇒ isGit=false / status=null / root=null', async () => {
    const dir = makeTempDir('liri-fake-git-');
    writeFileSync(join(dir, '.git'), 'garbage\n', 'utf-8');
    clearGitCache();

    const info = await getGitInfo(dir);

    expect(info).toEqual({
      branch: null,
      status: null,
      isGit: false,
      root: null,
    });
  });

  it('真实仓库 ⇒ 正常识别分支与干净状态', async () => {
    const dir = makeTempDir('liri-real-git-');
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '--allow-empty',
        '-m',
        'init',
        '-q',
      ],
      { cwd: dir }
    );
    clearGitCache();

    const info = await getGitInfo(dir);

    expect(info.isGit).toBe(true);
    expect(info.root).toBe(dir);
    expect(info.branch).toBeTruthy();
    expect(info.status).toBe('(clean)');
  });
});
