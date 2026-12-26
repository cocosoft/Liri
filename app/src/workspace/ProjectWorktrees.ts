/**
 * Phase 4.5：项目工作树状态查询（只读）。
 *
 * 通过 `git worktree list --porcelain` 列出主工作树 + linked worktree，
 * 并补充 exists/dirty 状态；所有 git 调用使用参数数组（防注入）。
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, statSync } from 'node:fs';
import { REQUEST_TIMEOUT } from '@openliri/infra/constants';

const execFileAsync = promisify(execFile);

export interface ProjectWorktreeEntry {
  path: string;
  branch: string | null;
  head: string | null;
  isMain: boolean;
  exists: boolean;
  dirty: boolean;
}

export interface ProjectWorktreesResult {
  repoPath: string;
  isGitRepo: boolean;
  worktrees: ProjectWorktreeEntry[];
}

async function runGit(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    timeout: REQUEST_TIMEOUT,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

function parseWorktreeList(stdout: string): Array<{
  path: string;
  branch: string | null;
  head: string | null;
}> {
  const entries: Array<{
    path: string;
    branch: string | null;
    head: string | null;
  }> = [];
  for (const block of stdout.split(/\r?\n\s*\r?\n/)) {
    const lines = block.split(/\r?\n/).filter(Boolean);
    const pathLine = lines.find((l) => l.startsWith('worktree '));
    if (!pathLine) continue;
    const path = pathLine.slice('worktree '.length).trim();
    const headLine = lines.find((l) => l.startsWith('HEAD '));
    const branchLine = lines.find((l) => l.startsWith('branch '));
    let branch: string | null = null;
    if (branchLine) {
      const ref = branchLine.slice('branch '.length).trim();
      branch = ref.startsWith('refs/heads/')
        ? ref.slice('refs/heads/'.length)
        : ref;
    }
    entries.push({
      path,
      branch,
      head: headLine ? headLine.slice('HEAD '.length).trim() : null,
    });
  }
  return entries;
}

async function isDirty(worktreePath: string): Promise<boolean> {
  try {
    const stdout = await runGit(['-C', worktreePath, 'status', '--porcelain']);
    return stdout.trim().length > 0;
  } catch {
    // @ignore-catch — 工作树状态查询失败按不脏展示，不阻塞列表
    return false;
  }
}

export async function listProjectWorktrees(
  repoPath: string
): Promise<ProjectWorktreesResult> {
  if (!existsSync(repoPath) || !statSync(repoPath).isDirectory()) {
    return { repoPath, isGitRepo: false, worktrees: [] };
  }
  try {
    const inside = await runGit([
      '-C',
      repoPath,
      'rev-parse',
      '--is-inside-work-tree',
    ]);
    if (inside.trim() !== 'true') {
      return { repoPath, isGitRepo: false, worktrees: [] };
    }
    const stdout = await runGit([
      '-C',
      repoPath,
      'worktree',
      'list',
      '--porcelain',
    ]);
    const parsed = parseWorktreeList(stdout);
    const worktrees: ProjectWorktreeEntry[] = [];
    for (let i = 0; i < parsed.length; i++) {
      const item = parsed[i]!;
      const exists = existsSync(item.path);
      worktrees.push({
        ...item,
        isMain: i === 0,
        exists,
        dirty: exists ? await isDirty(item.path) : false,
      });
    }
    return { repoPath, isGitRepo: true, worktrees };
  } catch {
    // @ignore-catch — 非 git 仓库/命令失败按非仓库返回
    return { repoPath, isGitRepo: false, worktrees: [] };
  }
}
