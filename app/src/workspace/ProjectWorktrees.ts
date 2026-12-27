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
import {
  listWorktreeCleanups,
  recordWorktreeCleanup,
  type ProjectWorktreeCleanupRecord,
} from './ProjectWorktreeCleanupLog';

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

export interface ProjectWorktreeSnapshot {
  hash: string;
  subject: string;
  committedAt: string;
}

export interface ProjectWorktreesResult {
  repoPath: string;
  isGitRepo: boolean;
  worktrees: ProjectWorktreeEntry[];
  environment?: ProjectWorktreeEnvironmentSummary;
  snapshots?: ProjectWorktreeSnapshot[];
  cleanupHistory?: ProjectWorktreeCleanupRecord[];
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
  options?: { snapshot?: boolean; blockedReason?: string }
): Promise<ProjectWorktreeHandoffResult> {
  const recordCleanup = (
    status: ProjectWorktreeCleanupRecord['status'],
    reason?: string,
    snapshot?: string
  ) =>
    recordWorktreeCleanup(repoPath, {
      worktreePath,
      status,
      ...(reason ? { reason: reason.slice(0, 500) } : {}),
      ...(snapshot ? { snapshot } : {}),
      recordedAt: Date.now(),
    });
  if (options?.blockedReason) {
    recordCleanup('retained', options.blockedReason);
    return {
      ok: false,
      message: '工作树清理被阻塞，已保留',
      error: options.blockedReason,
    };
  }
  try {
    const { loadWorktreeEnvironment } = await import('@modules/workspaces');
    if (loadWorktreeEnvironment(repoPath)?.retainWorktrees === true) {
      recordCleanup('retained', 'retained_by_config');
      return {
        ok: false,
        message: '工作树被项目环境配置标记为永久保留，未清理',
        error: 'retained_by_config',
      };
    }
  } catch {
    // @ignore-catch — 配置非法时 fail-closed 保留工作树，不执行删除
    recordCleanup('retained', 'invalid_environment_config');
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
      recordCleanup('failed', 'snapshot_failed');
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
  if (ok) {
    recordCleanup('removed', undefined, snapshotCommit);
  } else {
    const errorText = result.error ?? result.message ?? '清理失败';
    const retained =
      errorText.includes('未提交改动') ||
      errorText.includes('永久保留') ||
      errorText.includes('cleanup') ||
      errorText.includes('环境配置');
    recordCleanup(retained ? 'retained' : 'failed', errorText);
  }
  return {
    ok,
    message: snapshotCommit
      ? `已创建快照 ${snapshotCommit.slice(0, 8)} 并清理工作树`
      : (result.message ?? (ok ? '工作树已清理' : '清理失败')),
    ...(snapshotCommit ? { snapshot: snapshotCommit } : {}),
    ...(result.error ? { error: result.error } : {}),
  };
}

export interface ProjectWorktreeActionResult {
  ok: boolean;
  ran: boolean;
  reason?: string;
  message: string;
  exitCode?: number | null;
  timedOut?: boolean;
}

/**
 * Issue #217：执行环境配置中的命名 action（仅受信工作区实际运行）。
 */
export async function runProjectWorktreeAction(
  repoPath: string,
  worktreePath: string,
  action: string,
  options?: { trusted?: boolean }
): Promise<ProjectWorktreeActionResult> {
  if (!/^[A-Za-z0-9_-]+$/.test(action)) {
    return {
      ok: false,
      ran: false,
      reason: 'invalid_action',
      message: 'action 名称不合法，只允许字母、数字、连字符和下划线',
    };
  }
  const tail = (text?: string): string => {
    const trimmed = (text ?? '').trim();
    return trimmed.length > 1000 ? `...${trimmed.slice(-1000)}` : trimmed;
  };
  try {
    const mod = await import('@modules/workspaces');
    let config: ReturnType<typeof mod.loadWorktreeEnvironment>;
    try {
      config = mod.loadWorktreeEnvironment(repoPath);
    } catch (error) {
      // @ignore-catch — 非法配置显式返回 invalid_config
      return {
        ok: false,
        ran: false,
        reason: 'invalid_config',
        message: `工作树环境配置非法：${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
    if (!config) {
      return {
        ok: false,
        ran: false,
        reason: 'no_config',
        message: '工作树环境配置不存在',
      };
    }
    if (!config.actions || !(action in config.actions)) {
      return {
        ok: false,
        ran: false,
        reason: 'no_action',
        message: `未配置 action: ${action}`,
      };
    }
    const trusted =
      options?.trusted ?? (await mod.isWorktreeEnvironmentTrusted(repoPath));
    const result = await mod.runWorktreeEnvironmentAction({
      workspaceRoot: repoPath,
      worktreePath,
      action,
      trusted,
    });
    const output = [tail(result.stdout), tail(result.stderr)]
      .filter((part) => part.length > 0)
      .join('\n');
    if (!result.ran) {
      const reason = result.reason ?? 'script_failed';
      return {
        ok: false,
        ran: false,
        reason,
        message:
          reason === 'untrusted'
            ? '工作区未受信，已跳过执行 action'
            : reason === 'no_script'
              ? 'action 未配置可执行命令'
              : (result.error ?? `action 未执行（${reason}）`),
      };
    }
    if (!result.ok) {
      const reason = result.reason ?? 'script_failed';
      const detail = result.timedOut
        ? '超时'
        : result.exitCode !== undefined && result.exitCode !== null
          ? `exit=${result.exitCode}`
          : (result.error ?? '执行失败');
      return {
        ok: false,
        ran: true,
        reason,
        ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
        ...(result.timedOut !== undefined ? { timedOut: result.timedOut } : {}),
        message: `Action "${action}" 执行失败（${detail}）${
          output ? `\n${output}` : ''
        }`,
      };
    }
    return {
      ok: true,
      ran: true,
      ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
      ...(result.timedOut !== undefined ? { timedOut: result.timedOut } : {}),
      message: `Action "${action}" 执行成功${output ? `\n${output}` : ''}`,
    };
  } catch (error) {
    return {
      ok: false,
      ran: false,
      reason: 'script_failed',
      message: `执行 action 失败：${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
}

async function listWorktreeSnapshots(
  repoPath: string
): Promise<ProjectWorktreeSnapshot[]> {
  try {
    const stdout = await runGit([
      '-C',
      repoPath,
      'log',
      '--all',
      '--grep=^snapshot: worktree ',
      '--format=%H%x09%cI%x09%s',
      '-n',
      '10',
    ]);
    return stdout
      .split(/\r?\n/)
      .map((line) => {
        const [hash, committedAt, ...rest] = line.split('\t');
        if (!hash || !committedAt) return null;
        return {
          hash,
          committedAt,
          subject: rest.join('\t'),
        };
      })
      .filter((item): item is ProjectWorktreeSnapshot => item !== null);
  } catch {
    // @ignore-catch — 无提交/查询失败按无快照处理，不阻断列表
    return [];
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
    let environment: ProjectWorktreeEnvironmentSummary | undefined;
    try {
      const { loadWorktreeEnvironment, loadWorktreeEnvironmentLastRuns } =
        await import('@modules/workspaces');
      const config = loadWorktreeEnvironment(repoPath);
      if (config) {
        const runs = loadWorktreeEnvironmentLastRuns(repoPath).map((run) => ({
          worktreePath: run.worktreePath,
          phase: run.phase,
          ...(run.action ? { action: run.action } : {}),
          ok: run.ok,
          ...(run.reason ? { reason: run.reason } : {}),
          ...(run.exitCode !== undefined ? { exitCode: run.exitCode } : {}),
          ...(run.timedOut !== undefined ? { timedOut: run.timedOut } : {}),
          finishedAt: run.finishedAt,
        }));
        const lastRun = runs[0];
        environment = {
          configured: true,
          setup: config.setup !== undefined,
          cleanup: config.cleanup !== undefined,
          actions: Object.keys(config.actions ?? {}),
          retainWorktrees: config.retainWorktrees === true,
          ...(lastRun ? { lastRun } : {}),
          ...(runs.length > 0 ? { lastRuns: runs } : {}),
        };
      }
    } catch {
      // @ignore-catch — 环境配置非法时不阻断工作树列表（面板不展示配置态）
    }
    const snapshots = await listWorktreeSnapshots(repoPath);
    const cleanupHistory = listWorktreeCleanups(repoPath);
    return {
      repoPath,
      isGitRepo: true,
      worktrees,
      ...(environment ? { environment } : {}),
      ...(snapshots.length > 0 ? { snapshots } : {}),
      ...(cleanupHistory.length > 0 ? { cleanupHistory } : {}),
    };
  } catch {
    // @ignore-catch — 非 git 仓库/命令失败按非仓库返回
    return { repoPath, isGitRepo: false, worktrees: [] };
  }
}
