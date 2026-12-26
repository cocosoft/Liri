/**
 * Phase 1.2：进入 worktree 工具成功创建后必须调用会话工作目录切换回调
 * （由执行链路注入 CoreAPI.updateSessionWorkspace，工具本身不直接读写会话存储）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EnterWorktreeTool } from '../../../packages/tool-workspace/src/tool-workspace/EnterWorktreeTool/EnterWorktreeTool';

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

function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'ws-enter-cwd-'));
  roots.push(root);
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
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
  return repo;
}

describe('EnterWorktreeTool — 切换会话工作目录', () => {
  it('创建成功 ⇒ 调用 updateSessionWorkspace(worktree_path)', async () => {
    const repo = makeRepo();
    const tool = new EnterWorktreeTool();
    let switchedTo: string | undefined;
    const context = {
      sessionId: 'sess-wt',
      options: { cwd: repo },
      updateSessionWorkspace: async (workspacePath: string) => {
        switchedTo = workspacePath;
        return true;
      },
    } as never;

    const result = await tool.execute({ slug: 'cwd-test' }, context);
    const data = result.data as {
      success: boolean;
      worktree_path?: string;
      base_commit?: string;
      repository_root?: string;
      message?: string;
    };

    expect(data.success).toBe(true);
    expect(data.worktree_path).toBeDefined();
    expect(switchedTo).toBe(data.worktree_path);
    expect(data.base_commit).toMatch(/^[0-9a-f]{7,40}$/);
    expect(data.repository_root).toBeTruthy();
  });

  it('创建成功但切换失败 ⇒ 返回失败（保留 worktree_path 供用户定位）', async () => {
    const repo = makeRepo();
    const tool = new EnterWorktreeTool();
    const context = {
      sessionId: 'sess-wt',
      options: { cwd: repo },
      updateSessionWorkspace: async () => false,
    } as never;

    const result = await tool.execute({ slug: 'switch-fail' }, context);
    const data = result.data as {
      success: boolean;
      worktree_path?: string;
      message?: string;
    };

    expect(data.success).toBe(false);
    expect(data.worktree_path).toBeDefined();
    expect(data.message).toContain('切换');
  });
});
