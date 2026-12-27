/**
 * Phase 1.1 / 1.5：WorkspaceGit 安全闭环（工作树移除必须保留未提交改动）。
 *
 * 旧实现 removeWorktree 无条件 `git worktree remove --force` 且失败后 rmSync，
 * 会把隔离区的未提交成果静默删掉。本测试锁定：脏工作树默认保留；干净工作树可移除。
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

import { WorkspaceGit } from '../../../packages/workspaces/src/workspaces/WorkspaceGit';
import { GitWorktreeProvider } from '../../../packages/workspaces/src/workspaces/provider/GitWorktreeProvider';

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
  const root = mkdtempSync(join(tmpdir(), 'ws-git-safe-'));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  roots.push(root);
  const git = (args: string[]) =>
    execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git(['init', '-q']);
  git(['config', 'user.name', 'test']);
  git(['config', 'user.email', 'test@example.com']);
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

describe('WorkspaceGit — 工作树移除安全', () => {
  it('有未提交改动 ⇒ 默认不删除工作树（保留成果）', async () => {
    const { repo } = makeRepo();
    const manager = new WorkspaceGit({ baseDir: repo });
    const info = await manager.createWorktree('sess-dirty');

    writeFileSync(join(info.worktreePath, 'dirty.txt'), 'agent work', 'utf-8');
    await manager.removeWorktree('sess-dirty');

    expect(existsSync(info.worktreePath)).toBe(true);
    expect(existsSync(join(info.worktreePath, 'dirty.txt'))).toBe(true);
  });

  it('干净工作树 ⇒ 正常移除', async () => {
    const { repo } = makeRepo();
    const manager = new WorkspaceGit({ baseDir: repo });
    const info = await manager.createWorktree('sess-clean');

    await manager.removeWorktree('sess-clean');

    expect(existsSync(info.worktreePath)).toBe(false);
  });

  it('snapshot 清理：脏工作树先快照再移除，分支保留成果', async () => {
    const { repo } = makeRepo();
    const manager = new WorkspaceGit({ baseDir: repo });
    const info = await manager.createWorktree('sess-snap');

    writeFileSync(join(info.worktreePath, 'dirty.txt'), 'agent work', 'utf-8');
    await manager.removeWorktree('sess-snap', { snapshot: true });

    expect(existsSync(info.worktreePath)).toBe(false);
    const content = execFileSync(
      'git',
      ['show', `${info.worktreeBranch}:dirty.txt`],
      { cwd: repo, encoding: 'utf8' }
    );
    expect(content).toBe('agent work');
  });

  it('GitWorktreeProvider.dispose 清理干净检出但保留分支', async () => {
    const { repo } = makeRepo();
    const provider = new GitWorktreeProvider({ projectRoot: repo });
    const handle = await provider.prepare({
      runId: 'run-keep-branch',
      projectRoot: repo,
    });

    await provider.dispose(handle, { keep: false });

    expect(existsSync(handle.cwd)).toBe(false);
    const branch = execFileSync(
      'git',
      ['branch', '--list', 'bridge/run-keep-branch'],
      { cwd: repo, encoding: 'utf8' }
    );
    expect(branch).toContain('bridge/run-keep-branch');
  });
});
