// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * WorkspacePruner — worktree 残留扫描与安全回收（Phase 1.5）
 *
 * - `git worktree prune` 清理失效注册；
 * - 未注册目录只上报/保留，不再自动 rmSync（可能含用户成果）；
 * - 命名空间内残留工作树仅在干净时非 force 移除，带改动保留，分支默认保留。
 */
import { mkdirSync, rmSync } from 'fs';
import { runGitSerialized } from './gitWriteLock';
import { execFile as nodeExecFile } from 'child_process';
import { promisify } from 'util';
import { existsSync, readdirSync } from 'fs';
import { join } from 'path';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('workspaces:pruner');

/**
 * 外部命令执行（**异步**，阻塞源收敛 2026-10-04）。
 * Phase 1.5：改用 execFile 数组参数（不经 shell），避免路径/分支名注入。
 */
const execFileAsync = promisify(nodeExecFile);

async function runGit(
  args: string[],
  cwd: string
): Promise<{ stdout: string; stderr: string }> {
  return runGitSerialized(cwd, async () => {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      windowsHide: true,
    });
    return { stdout: String(stdout), stderr: String(stderr) };
  });
}

/** 路径归一化（Windows 反斜杠 → 正斜杠），供 git 输出与 join 结果比较 */
function normPath(p: string): string {
  return p.replace(/\\/g, '/');
}

/** 比较键：Windows 大小写不敏感（issue #2570），POSIX 保持原样 */
function pathCompareKey(p: string): string {
  const normalized = normPath(p);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * 清理指定 git 仓库的失效注册，并列出**未注册目录**（Phase 1.5：不静默删除）。
 *
 * @param gitRoot 主仓库根目录
 * @returns 发现但未删除的未注册目录路径（等待人工确认/后续受管清理）
 */
export async function pruneOrphanWorktrees(
  gitRoot: string,
  options: { reclaimRegistered?: boolean; sanitizeSafeDirectory?: boolean } = {}
): Promise<string[]> {
  const retained: string[] = [];

  // 1. git 侧清理失效注册（仅移除 .git/worktrees 中的失效元数据，不动用户目录）
  try {
    await runGit(['worktree', 'prune'], gitRoot);
  } catch {
    // @ignore-catch — prune 失败不阻断目录扫描
  }

  // 2. 获取当前注册的 worktree 路径
  const registered = new Set<string>();
  try {
    const { stdout: list } = await runGit(
      ['worktree', 'list', '--porcelain'],
      gitRoot
    );
    for (const line of list.split('\n')) {
      if (line.startsWith('worktree ')) {
        registered.add(pathCompareKey(line.slice('worktree '.length).trim()));
      }
    }
  } catch {
    // @ignore-catch — list 失败（非 git 仓库等）则跳过注册检查
  }

  // 3. 扫描 worktrees 目录：传统目录保留待确认；.agents/worktrees 受管残留自动清理
  const worktreesDir = join(gitRoot, '..', 'worktrees');
  if (existsSync(worktreesDir)) {
    try {
      const entries = readdirSync(worktreesDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const p = join(worktreesDir, entry.name);
        if (registered.has(pathCompareKey(p))) continue;
        retained.push(p);
        logger.warn(
          'pruneOrphanWorktrees: 发现未注册目录，保留待确认（不自动删除）',
          {
            path: p,
          }
        );
      }
    } catch {
      // @ignore-catch — 目录不可读则跳过
    }
  }

  // #2623：.agents/worktrees 下未注册残留目录属于受管隔离区，安全回收并清理 safe.directory
  const managedDir = join(gitRoot, '.agents', 'worktrees');
  if (existsSync(managedDir)) {
    try {
      const entries = readdirSync(managedDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const p = join(managedDir, entry.name);
        if (registered.has(pathCompareKey(p))) continue;
        try {
          rmSync(p, { recursive: true, force: true });
          await runGit(
            ['config', '--global', '--unset-all', 'safe.directory', p],
            gitRoot
          ).catch(() => {});
          logger.warn('pruneOrphanWorktrees: 已清理受管残留目录', {
            path: p,
          });
        } catch (rmErr) {
          retained.push(p);
          logger.warn('pruneOrphanWorktrees: 清理受管残留目录失败', {
            path: p,
            error: rmErr instanceof Error ? rmErr.message : String(rmErr),
          });
        }
      }
    } catch {
      // @ignore-catch — 目录不可读则跳过
    }
  }

  // #2676：启动维护时回收已注册但可安全回收的 worktree（已合并/detached 且干净），
  // 并清理全局 `safe.directory=*` 通配符（测试默认关闭，避免改到开发机全局配置）。
  if (options.reclaimRegistered === true) {
    await reclaimStaleRegisteredWorktrees(gitRoot);
  }
  if (options.sanitizeSafeDirectory === true) {
    await sanitizeGlobalSafeDirectory(gitRoot);
  }

  return retained;
}

/**
 * 批量清理多个仓库的孤儿 worktree（启动扫描用）
 * @param gitRoots 待检查的仓库根目录列表
 */
export async function pruneWorkspaceResidue(
  gitRoots: string[]
): Promise<{ pruned: string[]; checkedRepos: number }> {
  const pruned: string[] = [];
  let checkedRepos = 0;
  for (const gitRoot of gitRoots) {
    try {
      const result = await pruneOrphanWorktrees(gitRoot, {
        reclaimRegistered: true,
        sanitizeSafeDirectory: true,
      });
      pruned.push(...result);
      checkedRepos++;
    } catch {
      // @ignore-catch — 单仓库清理失败不影响其他
    }
  }
  if (pruned.length > 0) {
    logger.warn('pruneWorkspaceResidue: 发现未注册工作树目录（保留待确认）', {
      count: pruned.length,
    });
  }
  return { pruned, checkedRepos };
}

/** 某个命名空间下**已注册**的 worktree（纯解析产物） */
export interface NamespaceWorktree {
  path: string;
  /** 短分支名（`refs/heads/` 已剥离）；detached ⇒ 缺省 */
  branch?: string;
}

/** #2676：已注册 worktree 条目（`git worktree list --porcelain` 纯解析产物） */
export interface RegisteredWorktreeInfo {
  path: string;
  head?: string;
  branch?: string;
  detached: boolean;
}

/** #2676：解析 `git worktree list --porcelain`（顺序与 git 输出一致，首项为主工作树） */
export function parseRegisteredWorktrees(
  porcelain: string
): RegisteredWorktreeInfo[] {
  const out: RegisteredWorktreeInfo[] = [];
  for (const block of porcelain.split(/\r?\n\s*\r?\n/)) {
    let path: string | undefined;
    let head: string | undefined;
    let branch: string | undefined;
    let detached = false;
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) {
        path = line.slice('worktree '.length).trim();
      } else if (line.startsWith('HEAD ')) {
        head = line.slice('HEAD '.length).trim();
      } else if (line.startsWith('branch ')) {
        const ref = line.slice('branch '.length).trim();
        branch = ref.startsWith('refs/heads/')
          ? ref.slice('refs/heads/'.length)
          : ref;
      } else if (line.trim() === 'detached') {
        detached = true;
      }
    }
    if (path) {
      out.push({
        path,
        ...(head ? { head } : {}),
        ...(branch ? { branch } : {}),
        detached,
      });
    }
  }
  return out;
}

/** #2676：已注册 worktree 回收结果 */
export interface WorktreeReclaimResult {
  removed: string[];
  skipped: Array<{
    path: string;
    reason:
      | 'dirty'
      | 'protected_branch'
      | 'unmerged'
      | 'unreadable'
      | 'remove_failed';
    detail?: string;
  }>;
}

async function tryGit(
  gitRoot: string,
  args: string[]
): Promise<{ ok: boolean; stdout: string }> {
  try {
    const { stdout } = await runGit(args, gitRoot);
    return { ok: true, stdout };
  } catch {
    return { ok: false, stdout: '' };
  }
}

/**
 * #2676：回收**已注册**但已无用的 worktree（主工作树与受保护分支除外）。
 *
 * 安全边界：
 * - 只回收「干净」（`git status --porcelain` 为空）且分支/HEAD 已合并进 main/master
 *   （包含 detached 指向已合并提交）的 worktree；有改动/未跟踪/未合并/不可读一律保留；
 * - 受保护分支（默认 `main`/`master` + 主工作树当前分支）一律保留并记录；
 * - 使用非 force 的 `git worktree remove -- <path>`；不删除分支；清理对应 safe.directory 条目。
 */
export async function reclaimStaleRegisteredWorktrees(
  gitRoot: string,
  options: { protectedBranches?: readonly string[] } = {}
): Promise<WorktreeReclaimResult> {
  const result: WorktreeReclaimResult = { removed: [], skipped: [] };
  const listed = await tryGit(gitRoot, ['worktree', 'list', '--porcelain']);
  if (!listed.ok) return result;
  const entries = parseRegisteredWorktrees(listed.stdout);
  if (entries.length <= 1) return result;

  const main = entries[0]!;
  const protectedBranches = new Set<string>(
    options.protectedBranches ?? ['main', 'master']
  );
  if (main.branch) protectedBranches.add(main.branch);

  let baseRef: string | undefined;
  for (const candidate of ['refs/heads/main', 'refs/heads/master']) {
    const probe = await tryGit(gitRoot, [
      'rev-parse',
      '--verify',
      '--quiet',
      candidate,
    ]);
    if (probe.ok && probe.stdout.trim()) {
      baseRef = probe.stdout.trim();
      break;
    }
  }
  if (!baseRef) baseRef = main.head;
  if (!baseRef) return result;

  for (const entry of entries.slice(1)) {
    if (pathCompareKey(entry.path) === pathCompareKey(main.path)) continue;
    if (entry.branch && protectedBranches.has(entry.branch)) {
      result.skipped.push({ path: entry.path, reason: 'protected_branch' });
      logger.warn(
        'reclaimStaleRegisteredWorktrees: 受保护分支 worktree，保留',
        {
          path: entry.path,
          branch: entry.branch,
        }
      );
      continue;
    }
    if (!existsSync(entry.path)) continue;
    const status = await tryGit(entry.path, ['status', '--porcelain']);
    if (!status.ok) {
      result.skipped.push({ path: entry.path, reason: 'unreadable' });
      continue;
    }
    if (status.stdout.trim().length > 0) {
      result.skipped.push({ path: entry.path, reason: 'dirty' });
      continue;
    }
    const ref = entry.branch ? `refs/heads/${entry.branch}` : entry.head;
    if (!ref) {
      result.skipped.push({ path: entry.path, reason: 'unmerged' });
      continue;
    }
    const ancestor = await tryGit(gitRoot, [
      'merge-base',
      '--is-ancestor',
      ref,
      baseRef,
    ]);
    if (!ancestor.ok) {
      result.skipped.push({ path: entry.path, reason: 'unmerged' });
      continue;
    }
    try {
      await runGit(['worktree', 'remove', '--', entry.path], gitRoot);
      await runGit(
        ['config', '--global', '--unset-all', 'safe.directory', entry.path],
        gitRoot
      ).catch(() => {});
      result.removed.push(entry.path);
      logger.warn(
        'reclaimStaleRegisteredWorktrees: 已回收已合并/detached 的干净 worktree',
        { path: entry.path, branch: entry.branch }
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      result.skipped.push({
        path: entry.path,
        reason: 'remove_failed',
        detail,
      });
      logger.warn('reclaimStaleRegisteredWorktrees: 移除失败（保留）', {
        path: entry.path,
        error: detail,
      });
    }
  }
  return result;
}

/**
 * #2676：清理全局 `safe.directory` 中的 `*` 通配符（全盘绕过 git 仓库所有权校验）。
 *
 * 只移除字面量 `*` 条目，其余显式路径原样保留；返回清理后的值列表。
 */
export async function sanitizeGlobalSafeDirectory(
  gitRoot: string
): Promise<{ removedWildcards: number; values: string[] }> {
  const readValues = async (): Promise<string[]> => {
    const r = await tryGit(gitRoot, [
      'config',
      '--global',
      '--get-all',
      'safe.directory',
    ]);
    if (!r.ok) return [];
    return r.stdout
      .split(/\r?\n/)
      .map((value) => value.trim())
      .filter(Boolean);
  };
  const before = await readValues();
  const wildcardCount = before.filter((value) => value === '*').length;
  if (wildcardCount === 0) return { removedWildcards: 0, values: before };
  const unset = await tryGit(gitRoot, [
    'config',
    '--global',
    '--unset-all',
    'safe.directory',
    '^\\*$',
  ]);
  if (!unset.ok) {
    logger.warn('sanitizeGlobalSafeDirectory: 移除 safe.directory=* 失败', {
      removed: wildcardCount,
    });
    return { removedWildcards: 0, values: before };
  }
  logger.warn(
    'sanitizeGlobalSafeDirectory: 已移除全局 safe.directory=*（避免全盘绕过 git 仓库所有权校验）',
    { removed: wildcardCount }
  );
  return { removedWildcards: wildcardCount, values: await readValues() };
}

/**
 * 从 `git worktree list --porcelain` 输出中挑选**指定命名空间**的 worktree（纯函数）。
 *
 * 命名空间 = `{gitRoot}/../worktrees/` 下、**一级子目录**名以 `${prefix}-` 开头者。
 * 只认一级子目录 ⇒ 不可能命中主工作树或 worktrees 目录之外的路径。
 *
 * 2026-10-20（U-02 v2 / P4）：AlwaysOn 崩溃/异常退出会留下**已注册**的
 * `alwayson-*` worktree —— `pruneOrphanWorktrees()` 只删"未注册"目录，管不到这类
 * ⇒ 需要按前缀单独回收。
 */
export function selectNamespaceWorktrees(
  porcelain: string,
  worktreesDir: string,
  prefix: string
): NamespaceWorktree[] {
  const dirKey = pathCompareKey(worktreesDir).replace(/\/+$/, '');
  const namePrefix = `${prefix}-`;
  const selected: NamespaceWorktree[] = [];

  for (const block of porcelain.split(/\r?\n\s*\r?\n/)) {
    let path: string | undefined;
    let branch: string | undefined;
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) {
        path = normPath(line.slice('worktree '.length).trim());
      } else if (line.startsWith('branch ')) {
        const ref = line.slice('branch '.length).trim();
        branch = ref.startsWith('refs/heads/')
          ? ref.slice('refs/heads/'.length)
          : ref;
      }
    }
    if (!path) continue;
    const pathKey = pathCompareKey(path);
    if (!pathKey.startsWith(`${dirKey}/`)) continue;
    const baseKey = pathKey.slice(dirKey.length + 1);
    if (baseKey.includes('/')) continue;
    if (!baseKey.startsWith(namePrefix)) continue;
    selected.push(branch ? { path, branch } : { path });
  }
  return selected;
}

/**
 * 回收指定命名空间的**已注册** worktree（崩溃/异常退出残留），并删除其分支。
 *
 * @param projectRoot 项目根（内部解析 git root；非 git 仓库 ⇒ 空结果）
 * @param prefix 命名前缀（与 `WorkspaceGit` 的 `namePrefix` 一致，如 `alwayson`）
 * @returns 被移除的 worktree 路径
 */
export async function pruneNamespaceWorktrees(
  projectRoot: string,
  prefix: string
): Promise<string[]> {
  const removed: string[] = [];

  let gitRoot: string;
  try {
    const { stdout } = await runGit(
      ['rev-parse', '--show-toplevel'],
      projectRoot
    );
    gitRoot = stdout.trim();
    if (!gitRoot) return removed;
  } catch {
    // 非 git 仓库 ⇒ 不存在命名空间 worktree（调用方按"跳过本轮"处理）
    return removed;
  }

  let porcelain: string;
  try {
    const { stdout } = await runGit(
      ['worktree', 'list', '--porcelain'],
      gitRoot
    );
    porcelain = stdout;
  } catch {
    // @ignore-catch — list 失败则无法判定，保持原状（不误删）
    return removed;
  }

  const targets = selectNamespaceWorktrees(
    porcelain,
    join(gitRoot, '..', 'worktrees'),
    prefix
  );
  for (const target of targets) {
    // Phase 1.5：只回收"干净"工作树；有未提交/未跟踪改动或状态不可读 ⇒ 保留。
    try {
      const status = await runGit(['status', '--porcelain'], target.path);
      if (status.stdout.trim().length > 0) {
        logger.warn('pruneNamespaceWorktrees: 工作树有改动，保留', {
          prefix,
          path: target.path,
        });
        continue;
      }
      await runGit(['worktree', 'remove', '--', target.path], gitRoot);
      await runGit(
        ['config', '--global', '--unset-all', 'safe.directory', target.path],
        gitRoot
      ).catch(() => {});
      removed.push(target.path);
    } catch (error) {
      logger.warn('pruneNamespaceWorktrees: 移除残留 worktree 失败（保留）', {
        prefix,
        path: target.path,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    // Phase 1.5：分支默认保留（由用户/后续受管清理决定），不在此处 -D 删除。
  }

  if (removed.length > 0) {
    logger.warn('pruneNamespaceWorktrees: 已回收残留隔离区', {
      prefix,
      count: removed.length,
    });
  }
  return removed;
}
