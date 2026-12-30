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
  parseRegisteredWorktrees,
  pruneNamespaceWorktrees,
  pruneOrphanWorktrees,
  reclaimStaleRegisteredWorktrees,
  sanitizeGlobalSafeDirectory,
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

describe('#2676 已注册 worktree 回收与 safe.directory 通配符清理', () => {
  const git = (cwd: string, args: string[]): string =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });

  function makeMainRepo(): { root: string; repo: string } {
    const root = mkdtempSync(join(tmpdir(), 'ws-pruner-reclaim-'));
    const repo = join(root, 'repo');
    mkdirSync(repo, { recursive: true });
    roots.push(root);
    git(repo, ['init', '-q', '-b', 'main']);
    writeFileSync(join(repo, 'README.md'), 'init\n', 'utf-8');
    git(repo, ['add', '.']);
    git(repo, [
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

  it('parseRegisteredWorktrees 解析主/分支/detached 工作树', () => {
    const text = [
      'worktree /repo',
      'HEAD aaaa',
      'branch refs/heads/main',
      '',
      'worktree /tmp/wt-detached',
      'HEAD bbbb',
      'detached',
      '',
      'worktree /tmp/wt-feat',
      'HEAD cccc',
      'branch refs/heads/feat/x',
    ].join('\n');
    expect(parseRegisteredWorktrees(text)).toEqual([
      { path: '/repo', head: 'aaaa', branch: 'main', detached: false },
      {
        path: '/tmp/wt-detached',
        head: 'bbbb',
        detached: true,
      },
      { path: '/tmp/wt-feat', head: 'cccc', branch: 'feat/x', detached: false },
    ]);
  });

  it('回收已合并/detached 的干净 worktree；保留 dirty/unmerged/受保护分支', async () => {
    const { root, repo } = makeMainRepo();
    const wtMerged = join(root, 'wt-merged');
    const wtDetached = join(root, 'wt-detached');
    const wtDirty = join(root, 'wt-dirty');
    const wtUnmerged = join(root, 'wt-unmerged');
    const wtProtected = join(root, 'wt-protected');

    git(repo, ['worktree', 'add', '-q', '-b', 'feat/merged', wtMerged]);
    git(repo, ['worktree', 'add', '-q', '--detach', wtDetached, 'HEAD']);
    git(repo, ['worktree', 'add', '-q', '-b', 'feat/dirty', wtDirty]);
    writeFileSync(join(wtDirty, 'dirty.txt'), 'agent work', 'utf-8');
    git(repo, ['worktree', 'add', '-q', '-b', 'feat/unmerged', wtUnmerged]);
    writeFileSync(join(wtUnmerged, 'new.txt'), 'unmerged work', 'utf-8');
    git(wtUnmerged, ['add', '.']);
    git(wtUnmerged, [
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '-qm',
      'unmerged',
    ]);
    git(repo, ['worktree', 'add', '-q', '-b', 'feat/protect', wtProtected]);

    const result = await reclaimStaleRegisteredWorktrees(repo, {
      protectedBranches: ['feat/protect'],
    });

    expect(result.removed.map((p) => p.replace(/\\/g, '/'))).toEqual(
      expect.arrayContaining([
        wtMerged.replace(/\\/g, '/'),
        wtDetached.replace(/\\/g, '/'),
      ])
    );
    expect(existsSync(wtMerged)).toBe(false);
    expect(existsSync(wtDetached)).toBe(false);
    // 保留项：dirty / unmerged / 受保护分支
    expect(existsSync(wtDirty)).toBe(true);
    expect(existsSync(wtUnmerged)).toBe(true);
    expect(existsSync(wtProtected)).toBe(true);
    const reasons = new Map(
      result.skipped.map((item) => [item.path.replace(/\\/g, '/'), item.reason])
    );
    expect(reasons.get(wtDirty.replace(/\\/g, '/'))).toBe('dirty');
    expect(reasons.get(wtUnmerged.replace(/\\/g, '/'))).toBe('unmerged');
    expect(reasons.get(wtProtected.replace(/\\/g, '/'))).toBe(
      'protected_branch'
    );
  });

  it('sanitizeGlobalSafeDirectory 只移除 * 通配符，保留显式路径', async () => {
    const { repo } = makeMainRepo();
    const configRoot = mkdtempSync(join(tmpdir(), 'ws-pruner-gitconfig-'));
    roots.push(configRoot);
    const globalConfig = join(configRoot, 'gitconfig');
    const previous = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    try {
      git(repo, ['config', '--global', '--add', 'safe.directory', '*']);
      git(repo, ['config', '--global', '--add', 'safe.directory', 'E:/keep']);
      const result = await sanitizeGlobalSafeDirectory(repo);
      expect(result.removedWildcards).toBe(1);
      expect(result.values).toEqual(['E:/keep']);
      expect(result.values).not.toContain('*');
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = previous;
    }
  });
});
