/**
 * Phase 1.6：worktree handoff 到 Local——
 * 先把工作树改动回灌主项目，再把会话 cwd 切回主仓库；工作树保留不删除。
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

import { EnterWorktreeTool } from '../../../packages/tool-workspace/src/tool-workspace/EnterWorktreeTool/EnterWorktreeTool';
import { ExitWorktreeTool } from '../../../packages/tool-workspace/src/tool-workspace/ExitWorktreeTool/ExitWorktreeTool';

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
  const root = mkdtempSync(join(tmpdir(), 'ws-handoff-'));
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

describe('ExitWorktreeTool — handoff to Local', () => {
  it('回灌改动到主仓库并切换会话 cwd；工作树保留', async () => {
    const repo = makeRepo();
    const enter = new EnterWorktreeTool();
    let switchedTo: string | undefined;
    const baseCtx = {
      sessionId: 'sess-handoff',
      options: { cwd: repo },
      updateSessionWorkspace: async (p: string) => {
        switchedTo = p;
        return true;
      },
    } as never;

    const entered = await enter.execute({ slug: 'h1' }, baseCtx);
    const worktreePath = (entered.data as { worktree_path?: string })
      .worktree_path;
    expect(worktreePath).toBeDefined();
    expect(switchedTo).toBe(worktreePath);

    writeFileSync(join(worktreePath!, 'handoff.txt'), 'done\n', 'utf-8');

    const exit = new ExitWorktreeTool();
    const ctxInWorktree = {
      sessionId: 'sess-handoff',
      options: { cwd: worktreePath },
      updateSessionWorkspace: async (p: string) => {
        switchedTo = p;
        return true;
      },
    } as never;

    const result = await exit.execute(
      { slug: 'h1', handoff: true },
      ctxInWorktree
    );
    const data = result.data as { success: boolean; message?: string };

    expect(data.success).toBe(true);
    expect(switchedTo).toBe(repo);
    expect(readFileSync(join(repo, 'handoff.txt'), 'utf-8').trim()).toBe(
      'done'
    );
    expect(existsSync(worktreePath!)).toBe(true);
  });
});
