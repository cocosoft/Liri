/**
 * Phase 1.3：进入 worktree 时按 `.worktreeinclude` 复制被忽略的本地文件（对标 Codex）。
 *
 * 只复制 `.worktreeinclude` 匹配且被 git 忽略的文件；不复制未匹配的忽略文件/目录，
 * 不覆盖 tracked 文件。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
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

import { enterWorktree } from '../../../packages/workspaces/src/workspaces/commands/session';

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响断言 */
    }
  }
});

function makeRepo(): { root: string; repo: string } {
  const root = mkdtempSync(join(tmpdir(), 'ws-include-'));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  roots.push(root);
  const git = (args: string[]) =>
    execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git(['init', '-q']);
  writeFileSync(
    join(repo, '.gitignore'),
    '.env\nignored.txt\nsecrets/\n',
    'utf-8'
  );
  writeFileSync(join(repo, '.worktreeinclude'), '.env\n', 'utf-8');
  writeFileSync(join(repo, 'README.md'), 'tracked\n', 'utf-8');
  git(['add', '.gitignore', '.worktreeinclude', 'README.md']);
  git([
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-qm',
    'init',
  ]);
  writeFileSync(join(repo, '.env'), 'SECRET=1\n', 'utf-8');
  writeFileSync(join(repo, 'ignored.txt'), 'nope\n', 'utf-8');
  mkdirSync(join(repo, 'secrets'), { recursive: true });
  writeFileSync(join(repo, 'secrets', 'a.txt'), 'nope\n', 'utf-8');
  return { root, repo };
}

describe('enterWorktree — .worktreeinclude', () => {
  it('只复制匹配的忽略文件到新工作树', async () => {
    const { repo } = makeRepo();
    const result = await enterWorktree('s1', undefined, repo);
    expect(result.success).toBe(true);
    const worktreePath = (result.data as { worktree_path: string })
      .worktree_path;

    expect(existsSync(join(worktreePath, '.env'))).toBe(true);
    expect(readFileSync(join(worktreePath, '.env'), 'utf-8')).toBe(
      'SECRET=1\n'
    );
    expect(existsSync(join(worktreePath, 'ignored.txt'))).toBe(false);
    expect(existsSync(join(worktreePath, 'secrets', 'a.txt'))).toBe(false);
    expect(existsSync(join(worktreePath, 'README.md'))).toBe(true);
  });
});
