/**
 * P1-2（2026-12-05）：Worktree 工具的 cwd 必须来自 `context.options.cwd`。
 *
 * 修复前 `EnterWorktreeTool` / `ExitWorktreeTool` 恒用 `process.cwd()`，且底层
 * `enterWorktree` 的 `git branch` / `git worktree add` 也未带 `cwd` ⇒ 多项目 / 安装版
 * 会操作错误仓库。本用例把**进程 cwd 切到非 git 临时目录**（安全：回归时只会失败，
 * 不会在真实仓库里建 worktree），再让工具在 context cwd 指向的真实临时仓库执行。
 */
import { describe, it, expect, afterAll } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/Tool';
import { getEmptyToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { EnterWorktreeTool } from '../../../packages/tool-workspace/src/tool-workspace/EnterWorktreeTool/EnterWorktreeTool';
import { ExitWorktreeTool } from '../../../packages/tool-workspace/src/tool-workspace/ExitWorktreeTool/ExitWorktreeTool';

const base = mkdtempSync(join(tmpdir(), 'worktree-cwd-'));
const repo = join(base, 'repo');
const outside = join(base, 'outside');

afterAll(() => {
  try {
    rmSync(base, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
});

describe('P1-2：Worktree 工具按 context cwd 操作仓库', () => {
  it('context cwd 指向仓库、进程 cwd 非仓库 ⇒ 仍能在 context 仓库创建并移除 worktree', async () => {
    // 建真实临时仓库（git 不可用时跳过，不影响其他用例）
    try {
      const { mkdirSync } = await import('node:fs');
      mkdirSync(repo, { recursive: true });
      mkdirSync(outside, { recursive: true });
      execFileSync('git', ['init'], { cwd: repo });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], {
        cwd: repo,
      });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
      writeFileSync(join(repo, 'a.txt'), 'x');
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });
    } catch {
      return;
    }

    const slug = `ctx-${Date.now()}`;
    const empty = getEmptyToolUseContext();
    const context = {
      ...empty,
      options: { ...empty.options, cwd: repo },
    } as ToolUseContext;

    const previousCwd = process.cwd();
    process.chdir(outside);
    try {
      const entered = await new EnterWorktreeTool().execute({ slug }, context);
      expect(entered.data?.success).toBe(true);
      const worktreePath = entered.data?.worktree_path ?? '';
      // 2026-12-08：落点统一为 <gitRoot>/../worktrees/<slug>（与 WorkspaceGit/Pruner 同域）
      expect(basename(worktreePath)).toBe(slug);
      // Windows CI 的 tmpdir 是 8.3 短名（RUNNER~1），实现返回的是长名 ⇒ 两侧都归一后比较
      expect(realpathSync.native(dirname(worktreePath))).toBe(
        realpathSync.native(join(base, 'worktrees'))
      );

      const exited = await new ExitWorktreeTool().execute(
        { slug, remove: true },
        {
          ...context,
          options: { ...context.options, cwd: worktreePath },
        }
      );
      expect(exited.data?.success).toBe(true);
    } finally {
      process.chdir(previousCwd);
    }
  });
});
