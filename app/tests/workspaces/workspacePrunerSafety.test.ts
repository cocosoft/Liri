/**
 * Phase 1.5：WorkspacePruner 不得静默删除未注册目录或带未提交改动的残留工作树。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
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
  pruneNamespaceWorktrees,
  pruneOrphanWorktrees,
} from '../../../packages/workspaces/src/workspaces/WorkspacePruner';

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
  const root = mkdtempSync(join(tmpdir(), 'ws-pruner-safe-'));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  roots.push(root);
  const git = (args: string[]) =>
    execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git(['init', '-q']);
  writeFileSync(join(repo, 'README.md'), 'init\n', 'utf-8');
  git(['add', '.']);
  git([
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-qm',
    'init',
  ]);
  return { root, repo };
}

describe('WorkspacePruner — 保留待确认/带改动的工作树', () => {
  it('未注册目录不静默删除（保留文件等待确认）', async () => {
    const { root, repo } = makeRepo();
    const orphan = join(root, 'worktrees', 'user-notes');
    mkdirSync(orphan, { recursive: true });
    const keepFile = join(orphan, 'important.txt');
    writeFileSync(keepFile, 'do not delete', 'utf-8');

    await pruneOrphanWorktrees(repo);

    expect(existsSync(keepFile)).toBe(true);
  });

  it('命名空间内带未提交改动的残留工作树保留（不 force 删除）', async () => {
    const { root, repo } = makeRepo();
    const wtPath = join(root, 'worktrees', 'alwayson-s1');
    execFileSync(
      'git',
      ['worktree', 'add', '-q', '-b', 'alwayson/s1', wtPath],
      { cwd: repo, stdio: 'ignore' }
    );
    writeFileSync(join(wtPath, 'dirty.txt'), 'agent work', 'utf-8');

    await pruneNamespaceWorktrees(repo, 'alwayson');

    expect(existsSync(wtPath)).toBe(true);
    expect(existsSync(join(wtPath, 'dirty.txt'))).toBe(true);
  });
});
