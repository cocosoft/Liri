/**
 * Phase 4.5：项目工作树状态查询（只读）。
 *
 * 通过 `git worktree list --porcelain` 列出主工作树 + linked worktree，
 * 并补充 exists/dirty 状态；所有 git 调用使用参数数组（防注入）。
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, statSync } from 'node:fs';
import { basename } from 'node:path';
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

export interface ProjectWorktreeEnvironmentLastRun {
  worktreePath: string;
  phase: 'setup' | 'cleanup' | 'action';
  action?: string;
  ok: boolean;
  reason?: string;
  exitCode?: number | null;
  timedOut?: boolean;
  finishedAt: number;
}

export interface ProjectWorktreeEnvironmentSummary {
  configured: boolean;
  setup: boolean;
  cleanup: boolean;
  actions: string[];
  retainWorktrees: boolean;
  lastRun?: ProjectWorktreeEnvironmentLastRun;
}

export interface ProjectWorktreesResult {
  repoPath: string;
  isGitRepo: boolean;
  worktrees: ProjectWorktreeEntry[];
  environment?: ProjectWorktreeEnvironmentSummary;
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

export interface ProjectWorktreeHandoffResult {
  ok: boolean;
  message: string;
  error?: string;
  /** 冲突/失败时返回的补丁 diff（供 UI 展示） */
  diff?: string;
  /** 快照清理时生成的分支提交 */
  snapshot?: string;
}

/**
 * Phase 4.5：把 linked worktree 的改动回灌主项目（复用工作树 handoff 命令；
 * 成功后保留工作树与分支；失败保留改动并返回错误）。
 */
export async function handoffProjectWorktree(
  repoPath: string,
  worktreePath: string
): Promise<ProjectWorktreeHandoffResult> {
  const slug = basename(worktreePath);
  const { handoffWorktree } = await import('@modules/workspaces');
  const result = await handoffWorktree(slug, repoPath);
  const ok = result.success === true;
  const data = result.data as { diff?: unknown } | undefined;
  const diff = typeof data?.diff === 'string' ? data.diff : undefined;
  return {
    ok,
    message: result.message ?? (ok ? '已回灌主项目' : '回灌失败'),
    ...(result.error ? { error: result.error } : {}),
    ...(diff ? { diff } : {}),
  };
}

/**
 * Phase 4.5：清理 linked worktree（安全默认：仅干净工作树可移除；脏工作树拒绝并保留）。
 */
export async function removeProjectWorktree(
  repoPath: string,
  worktreePath: string,
  options?: { snapshot?: boolean }
): Promise<ProjectWorktreeHandoffResult> {
  try {
    const { loadWorktreeEnvironment } = await import('@modules/workspaces');
    if (loadWorktreeEnvironment(repoPath)?.retainWorktrees === true) {
      return {
        ok: false,
        message: '工作树被项目环境配置标记为永久保留，未清理',
        error: 'retained_by_config',
      };
    }
  } catch {
    // @ignore-catch — 配置非法时 fail-closed 保留工作树，不执行删除
    return {
      ok: false,
      message: '工作树环境配置非法，已保留工作树',
      error: 'invalid_environment_config',
    };
  }
  const slug = basename(worktreePath);
  let snapshotCommit: string | undefined;
  if (options?.snapshot) {
    try {
      const status = await runGit([
        '-C',
        worktreePath,
        'status',
        '--porcelain',
      ]);
      if (status.trim().length > 0) {
        await runGit(['-C', worktreePath, 'add', '-A']);
        await runGit([
          '-C',
          worktreePath,
          'commit',
          '-m',
          `snapshot: worktree ${slug} before cleanup`,
        ]);
        snapshotCommit = (
          await runGit(['-C', worktreePath, 'rev-parse', 'HEAD'])
        ).trim();
      }
    } catch (error) {
      return {
        ok: false,
        message: `创建快照失败，已保留工作树：${
          error instanceof Error ? error.message : String(error)
        }`,
        error: 'snapshot_failed',
      };
    }
  }
  const { exitWorktree } = await import('@modules/workspaces');
  const result = await exitWorktree(slug, false, repoPath);
  const ok = result.success === true;
  return {
    ok,
    message: snapshotCommit
      ? `已创建快照 ${snapshotCommit.slice(0, 8)} 并清理工作树`
      : (result.message ?? (ok ? '工作树已清理' : '清理失败')),
    ...(snapshotCommit ? { snapshot: snapshotCommit } : {}),
    ...(result.error ? { error: result.error } : {}),
  };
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
    let environment: ProjectWorktreeEnvironmentSummary | undefined;
    try {
      const { loadWorktreeEnvironment, loadWorktreeEnvironmentLastRun } =
        await import('@modules/workspaces');
      const config = loadWorktreeEnvironment(repoPath);
      if (config) {
        const lastRun = loadWorktreeEnvironmentLastRun(repoPath);
        environment = {
          configured: true,
          setup: config.setup !== undefined,
          cleanup: config.cleanup !== undefined,
          actions: Object.keys(config.actions ?? {}),
          retainWorktrees: config.retainWorktrees === true,
          ...(lastRun
            ? {
                lastRun: {
                  worktreePath: lastRun.worktreePath,
                  phase: lastRun.phase,
                  ...(lastRun.action ? { action: lastRun.action } : {}),
                  ok: lastRun.ok,
                  ...(lastRun.reason ? { reason: lastRun.reason } : {}),
                  ...(lastRun.exitCode !== undefined
                    ? { exitCode: lastRun.exitCode }
                    : {}),
                  ...(lastRun.timedOut !== undefined
                    ? { timedOut: lastRun.timedOut }
                    : {}),
                  finishedAt: lastRun.finishedAt,
                },
              }
            : {}),
        };
      }
    } catch {
      // @ignore-catch — 环境配置非法时不阻断工作树列表（面板不展示配置态）
    }
    return {
      repoPath,
      isGitRepo: true,
      worktrees,
      ...(environment ? { environment } : {}),
    };
  } catch {
    // @ignore-catch — 非 git 仓库/命令失败按非仓库返回
    return { repoPath, isGitRepo: false, worktrees: [] };
  }
}
