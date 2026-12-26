/**
 * Phase 1.4 cleanup 接入：exitWorktree 移除前执行 cleanup 阶段；
 * 配置非法/cleanup 失败时保留工作树（不静默删除）。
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
  enterWorktree,
  exitWorktree,
} from '../../../packages/workspaces/src/workspaces/commands/session';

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
  const root = mkdtempSync(join(tmpdir(), 'ws-cleanup-'));
  roots.push(root);
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  const git = (args: string[]) =>
    execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git(['init', '-q']);
  git(['config', 'user.name', 'test']);
  git(['config', 'user.email', 'test@example.com']);
  mkdirSync(join(repo, '.liri', 'environments'), { recursive: true });
  writeFileSync(
    join(repo, '.liri', 'environments', 'worktree.json'),
    '{ invalid json',
    'utf-8'
  );
  writeFileSync(join(repo, 'README.md'), 'init\n', 'utf-8');
  git(['add', '.']);
  git(['commit', '-qm', 'init']);
  return { root, repo };
}

describe('exitWorktree — cleanup 阶段', () => {
  it('环境配置非法 ⇒ 拒绝移除并保留工作树（fail loud）', async () => {
    const { repo } = makeRepo();
    const entered = await enterWorktree('c1', undefined, repo);
    expect(entered.success).toBe(true);
    const worktreePath = (entered.data as { worktree_path: string })
      .worktree_path;

    const exited = await exitWorktree('c1', false, repo);

    expect(exited.success).toBe(false);
    expect(existsSync(worktreePath)).toBe(true);
  });

  it('retainWorktrees=true ⇒ 即使 force 也拒绝移除并保留工作树', async () => {
    const { repo } = makeRepo();
    writeFileSync(
      join(repo, '.liri', 'environments', 'worktree.json'),
      JSON.stringify({ retainWorktrees: true }),
      'utf-8'
    );
    const entered = await enterWorktree('r1', undefined, repo);
    expect(entered.success).toBe(true);
    const worktreePath = (entered.data as { worktree_path: string })
      .worktree_path;

    const exited = await exitWorktree('r1', true, repo);

    expect(exited.success).toBe(false);
    expect(exited.error).toContain('永久保留');
    expect(existsSync(worktreePath)).toBe(true);
  });
});
