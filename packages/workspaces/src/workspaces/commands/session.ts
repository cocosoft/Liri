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
 * 工作空间会话命令
 * 负责 Agent 会话级别的 Git Worktree 进入/退出
 * 同时暴露为 CLI 子命令 (workspace enter/exit) 和 Agent 工具 (EnterWorktreeTool/ExitWorktreeTool)
 *
 * 安全口径（2026-12-08，来源 session_mxea0490cddd2065b9 的受控实验）：
 * - 所有 git 调用走 `execFile('git', [...])` **数组参数**，不经 shell；加引号在 cmd.exe
 *   下挡不住 `&`（实测 `evil & echo PWNED> marker &` 会真的执行）。
 * - `branch` 必须同时通过字符白名单与 `git check-ref-format --branch`。
 * - 落点统一为 `<gitRoot>/../worktrees/<slug>`，与 `WorkspaceGit` / `WorkspacePruner` 同域；
 *   exit 兼容旧落点 `<gitRoot>/../<slug>-worktree`。
 */
import { execFile as nodeExecFile } from 'child_process';
import { promisify } from 'util';
import { copyFileSync, existsSync, lstatSync, mkdirSync } from 'fs';
import { basename, dirname, isAbsolute, join, resolve } from 'path';
import type { CommandContext, CommandResult } from '@shared/types/command';
import { getLogger } from '@openliri/infra/monitoring';
import { canonicalizeWorkspacePath } from '@openliri/infra/environment';
import {
  isPathIgnored,
  parseGitignoreFile,
} from '@openliri/infra/utils/git/GitignoreParser';
import { applyWorktreeToProject } from '../apply/WorkspaceApply';
import {
  isWorktreeEnvironmentTrusted,
  loadWorktreeEnvironment,
  runWorktreeEnvironmentPhase,
} from '../WorktreeEnvironment';
const logger = getLogger('Workspace');

/**
 * 外部命令执行（**异步**，阻塞源收敛 2026-10-04，台账 V-2）。
 *
 * 原 `execSync` 让 worktree 的 add/remove/status 等 git 调用同步阻塞事件循环
 * （`git worktree add`/`status` 在中大仓可达秒级）。两个对外函数本就 async ⇒ 改 `promisify(execFile)`。
 * 2026-12-08：`exec` → `execFile`，参数数组化以根治命令注入。
 */
const execFileAsync = promisify(nodeExecFile);

/** 执行 git（数组参数，不经 shell） */
async function git(
  args: string[],
  cwd: string
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync('git', args, { cwd });
  return { stdout: String(stdout), stderr: String(stderr) };
}

/**
 * 验证 worktree slug 格式
 * 只允许字母、数字、连字符和下划线
 */
function validateSlug(slug: string): boolean {
  return /^[a-zA-Z0-9_-]+$/.test(slug);
}

/**
 * 验证 branch 名（字符白名单；再经 `git check-ref-format --branch` 权威校验）
 *
 * 白名单只负责挡住 shell 元字符；`..` / 首尾 `/` / 首字符 `-` 明确拒绝，
 * 避免 `refs/heads/../..` 之类的路径穿越与选项注入。
 */
function validateBranchName(branch: string): boolean {
  if (!/^[a-zA-Z0-9._/-]+$/.test(branch)) return false;
  if (branch.startsWith('-')) return false;
  if (branch.includes('..')) return false;
  if (branch.startsWith('/') || branch.endsWith('/')) return false;
  return true;
}

/**
 * 获取 Git 根目录
 */
async function getGitRoot(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await git(['rev-parse', '--show-toplevel'], cwd);
    return stdout.trim();
  } catch {
    return null;
  }
}

/**
 * 是否处于 Git 工作树（**同步、非 spawn**）
 *
 * 阻塞源收敛 2026-10-04（台账 V-2）：供 `isEnabled()` 这类**同步契约**使用，
 * 以上溯查找 `.git`（文件或目录，兼容 worktree/submodule 的 gitfile）替代
 * `git rev-parse --git-dir`，避免同步 spawn 阻塞事件循环。
 * 语义差异（如实）：不处理 `GIT_DIR` 环境变量与裸仓库；仅判定 `.git` 标记存在性。
 */
export function isInsideGitRepo(startDir: string = process.cwd()): boolean {
  let current = resolve(startDir);
  while (true) {
    if (existsSync(join(current, '.git'))) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * Phase 1.3：按仓库根 `.worktreeinclude`（gitignore 风格模式）复制被忽略的本地文件。
 *
 * 仅复制 `git ls-files --others --ignored --exclude-standard` 列出的忽略文件，
 * 且匹配 `.worktreeinclude` 规则；拒绝符号链接与越界相对路径，不覆盖 worktree 已有文件。
 */
async function copyWorktreeIncludeFiles(
  gitRoot: string,
  worktreePath: string
): Promise<number> {
  const includePath = join(gitRoot, '.worktreeinclude');
  if (!existsSync(includePath)) return 0;
  const { rules } = await parseGitignoreFile(includePath);
  if (rules.length === 0) return 0;

  const { stdout } = await git(
    ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'],
    gitRoot
  );
  const candidates = stdout.split('\0').filter((entry) => entry.length > 0);
  let copied = 0;
  for (const rel of candidates) {
    const normalized = rel.replace(/\\/g, '/');
    if (normalized.startsWith('/') || normalized.includes('..')) continue;
    const source = join(gitRoot, rel);
    if (!existsSync(source)) continue;
    try {
      if (lstatSync(source).isSymbolicLink()) continue;
    } catch {
      // @ignore-catch — 单个源文件 stat 失败跳过，不影响其余复制
      continue;
    }
    if (!isPathIgnored(source, rules, gitRoot)) continue;
    const dest = join(worktreePath, rel);
    if (existsSync(dest)) continue;
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(source, dest);
    copied++;
  }
  return copied;
}

/**
 * 进入 Worktree
 * 创建并切换到 git worktree，为 Agent 创建隔离的工作区
 * @param slug 工作区标识符
 * @param branch 基于的分支名称（可选）
 * @param cwd 当前工作目录
 */
export async function enterWorktree(
  slug: string,
  branch: string | undefined,
  cwd: string
): Promise<CommandResult> {
  if (!slug || slug.trim().length === 0) {
    return {
      success: false,
      type: 'error',
      error: 'slug 是必需的',
      message: '用法: /workspace enter <slug> [branch]',
    };
  }

  if (!validateSlug(slug)) {
    return {
      success: false,
      type: 'error',
      error: 'slug 格式无效。只允许字母、数字、连字符和下划线。',
      message: 'slug 格式无效。只允许字母、数字、连字符和下划线。',
    };
  }

  const gitRoot = await getGitRoot(cwd);
  if (!gitRoot) {
    return {
      success: false,
      type: 'error',
      error: '当前目录不在 Git 仓库中',
      message: '当前目录不在 Git 仓库中。请在 Git 仓库内使用此命令。',
    };
  }

  const branchName = branch || `worktree/${slug}`;
  if (!validateBranchName(branchName)) {
    return {
      success: false,
      type: 'error',
      error:
        'branch 格式无效。只允许字母、数字、点、连字符、下划线和斜杠，且不得包含 ".." 或以 "-" 开头。',
      message:
        'branch 格式无效。只允许字母、数字、点、连字符、下划线和斜杠，且不得包含 ".." 或以 "-" 开头。',
    };
  }

  try {
    // git 权威校验（与字符白名单双保险）
    await git(['check-ref-format', '--branch', branchName], gitRoot);
  } catch {
    return {
      success: false,
      type: 'error',
      error: `branch 名称不合法: ${branchName}`,
      message: `branch 名称不合法: ${branchName}`,
    };
  }

  // 落点与 WorkspaceGit / WorkspacePruner 对齐：<gitRoot>/../worktrees/<slug>
  const worktreesDir = join(gitRoot, '..', 'worktrees');
  const worktreePath = join(worktreesDir, slug);
  if (existsSync(worktreePath)) {
    return {
      success: false,
      type: 'error',
      error: `Worktree "${slug}" 已存在`,
      message: `Worktree "${slug}" 已存在于 ${worktreePath}`,
    };
  }

  try {
    mkdirSync(worktreesDir, { recursive: true });

    try {
      await git(
        ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`],
        gitRoot
      );
    } catch {
      await git(['branch', '--', branchName], gitRoot);
    }

    try {
      await git(['worktree', 'add', '--', worktreePath, branchName], gitRoot);
    } catch (error) {
      // 目录被手工删除但 git 注册残留 ⇒ `worktree add` 会失败。
      // 自愈：prune 失效注册后重试一次（Pruner 里已有同类逻辑）。
      if (existsSync(worktreePath)) throw error;
      try {
        await git(['worktree', 'prune'], gitRoot);
      } catch {
        // @ignore-catch — prune 失败则由下面的重试如实报错
      }
      await git(['worktree', 'add', '--', worktreePath, branchName], gitRoot);
    }

    try {
      const copied = await copyWorktreeIncludeFiles(gitRoot, worktreePath);
      if (copied > 0) {
        logger.info('Worktree 已复制 .worktreeinclude 忽略文件', {
          slug,
          copied,
        });
      }
    } catch (error) {
      // @ignore-catch — 忽略文件复制失败不阻断工作树创建（保留诊断日志）
      logger.warn('Worktree .worktreeinclude 复制失败', {
        slug,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    const baseCommit = (
      await git(['rev-parse', 'HEAD'], worktreePath)
    ).stdout.trim();
    logger.info(`Worktree 已创建: ${slug} (${worktreePath})`);

    return {
      success: true,
      type: 'text',
      message: `Worktree "${slug}" 已创建在 ${worktreePath}，基于分支 ${branchName}`,
      data: {
        slug,
        worktree_path: worktreePath,
        branch: branchName,
        base_commit: baseCommit,
        repository_root: resolve(gitRoot),
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      type: 'error',
      error: `创建 worktree 失败: ${message}`,
      message: `创建 worktree 失败: ${message}`,
    };
  }
}

/**
 * 退出 Worktree
 *
 * 语义（2026-12-08 修正）：`git worktree remove` 本身**必然删除目录**，没有"只脱离不删"模式。
 * 因此 `remove` 表示"是否允许强制"：
 * - `remove=false`（默认）：仅当工作树干净时移除；有未提交改动则拒绝（防数据丢失）。
 * - `remove=true`：强制移除（`--force`，含未提交 / ignored 文件），高危。
 *
 * @param slug 工作区标识符
 * @param remove 是否强制移除（默认 false）
 * @param cwd 当前工作目录
 */
export async function exitWorktree(
  slug: string,
  remove: boolean,
  cwd: string
): Promise<CommandResult> {
  if (!slug || slug.trim().length === 0) {
    return {
      success: false,
      type: 'error',
      error: 'slug 是必需的',
      message: '用法: /workspace exit <slug> [--force]',
      reason: 'invalid_slug',
    };
  }

  try {
    const currentBranch = (
      await git(['branch', '--show-current'], cwd)
    ).stdout.trim();

    const { stdout: worktreeList } = await git(
      ['worktree', 'list', '--porcelain'],
      cwd
    );

    // 首条 worktree 条目 = 主仓库路径（linked worktree 的 --show-toplevel 返回
    // worktree 自身，不能用作 chdir 目标）；后续按 **basename 精确匹配** 目标。
    // 兼容两种落点：新 `worktrees/<slug>`（basename=slug）与旧 `<slug>-worktree`。
    const wanted = new Set([slug, `${slug}-worktree`]);
    // #2587：使用统一 canonical 路径键，兼容符号链接/junction 别名、尾斜杠与大小写
    const normMatch = (p: string): string => {
      let canonical = resolve(p);
      try {
        canonical = canonicalizeWorkspacePath(canonical);
      } catch {
        // 不存在路径保留词法归一
      }
      return canonical
        .replace(/[\\/]+$/, '')
        .replace(/\\/g, '/')
        .toLowerCase();
    };
    const requestedAbs = isAbsolute(slug) ? normMatch(slug) : null;
    const blocks = worktreeList.split(/\r?\n\s*\r?\n/);
    let mainRepoPath = '';
    let worktreePath = '';
    const candidates: string[] = [];
    for (const block of blocks) {
      const line = block.split(/\r?\n/).find((l) => l.startsWith('worktree '));
      if (!line) continue;
      const p = line.slice('worktree '.length).trim();
      if (!mainRepoPath) {
        mainRepoPath = p;
        continue;
      }
      if (requestedAbs) {
        if (normMatch(p) === requestedAbs) candidates.push(p);
      } else if (wanted.has(basename(p))) {
        candidates.push(p);
      }
    }
    if (candidates.length > 1) {
      return {
        success: false,
        type: 'error',
        error: `Worktree "${slug}" 匹配到多个同名工作树，已拒绝猜测`,
        message: `存在多个同名 worktree，无法唯一确定目标：${slug}`,
        reason: 'worktree_ambiguous',
      };
    }
    worktreePath = candidates[0] ?? '';

    if (!worktreePath || !existsSync(worktreePath)) {
      // 目录已被手工删除但注册残留 ⇒ 清一次失效注册，保持 git 台账干净
      if (worktreePath) {
        try {
          await git(['worktree', 'prune'], cwd);
        } catch {
          // @ignore-catch — prune 失败不改变"未找到"结论
        }
      }
      return {
        success: false,
        type: 'error',
        error: `Worktree "${slug}" 未找到`,
        message: `找不到 worktree "${slug}"。`,
        reason: 'worktree_not_found',
      };
    }

    // G4（2026-08-31）：路径归一化比较——git 输出用正斜杠（C:/...），join() 在
    // Windows 用反斜杠（C:\...），原直接 === 比较在 Windows 恒不等 → 未 chdir 离开
    // worktree → `git worktree remove` 因 cwd 在待删目录内而 Permission denied。
    //
    // P1-2（2026-12-05）：不再 `process.chdir()`（全局状态会污染并发会话）；
    // 改为把 `cwd` 传给每条 git 命令 —— 从主仓库执行 remove 即可避免"cwd 在待删目录内"。
    const normPath = (p: string): string => p.replace(/\\/g, '/');
    const chdirTarget = mainRepoPath || (await getGitRoot(cwd));
    const removeCwd =
      normPath(worktreePath) === normPath(cwd) && chdirTarget
        ? chdirTarget
        : cwd;

    // Phase 1.4：移除前执行 cleanup（仅受信工作区运行；配置非法/执行失败则中止移除，保留工作树）
    const envRoot = resolve(mainRepoPath || chdirTarget || cwd);
    // Phase 1.5：永久保留标记优先于 force —— 无论是否强制都拒绝移除
    try {
      const envConfig = loadWorktreeEnvironment(envRoot);
      if (envConfig?.retainWorktrees === true) {
        logger.warn('exitWorktree 拒绝移除：项目配置标记工作树永久保留', {
          slug,
          worktreePath,
        });
        return {
          success: false,
          type: 'error',
          error: `Worktree "${slug}" 被项目环境配置标记为永久保留，拒绝移除`,
          message: `Worktree "${slug}" 已配置 retainWorktrees=true，不能移除；如需移除请先关闭该配置。`,
          reason: 'retained_by_config',
        };
      }
    } catch {
      // @ignore-catch — 非法配置由下方 cleanup 阶段统一 fail-closed 处理
    }
    const cleanup = await runWorktreeEnvironmentPhase({
      workspaceRoot: envRoot,
      worktreePath,
      phase: 'cleanup',
      trusted: await isWorktreeEnvironmentTrusted(envRoot),
    });
    if ((cleanup.ran && !cleanup.ok) || cleanup.reason === 'invalid_config') {
      const detail = cleanup.timedOut
        ? 'cleanup 超时'
        : (cleanup.error ?? cleanup.stderr?.slice(0, 500) ?? 'cleanup 失败');
      logger.warn('exitWorktree 中止移除：cleanup 失败/配置非法，保留工作树', {
        slug,
        worktreePath,
        reason: cleanup.reason,
      });
      return {
        success: false,
        type: 'error',
        error: `Worktree "${slug}" cleanup 失败，已保留工作树：${detail}`,
        message: `Worktree "${slug}" cleanup 阶段未通过，已保留工作树与改动：${detail}`,
        reason:
          cleanup.reason === 'invalid_config'
            ? 'invalid_config'
            : 'cleanup_failed',
      };
    }

    // G4（2026-08-31）：移除前检查未提交改动——防止 --force 静默丢弃数据。
    // 2026-12-08：仅在**非强制**档拦截；`remove=true` 是显式高危意图，允许强删。
    if (!remove) {
      let porcelain = '';
      try {
        porcelain = (
          await git(['status', '--porcelain'], worktreePath)
        ).stdout.trim();
      } catch {
        // @ignore-catch — status 执行失败不阻断（git worktree remove 自身仍有保护）
      }
      if (porcelain.length > 0) {
        const changedLines = porcelain.split('\n');
        const preview = changedLines.slice(0, 20).join('\n');
        const more =
          changedLines.length > 20
            ? `\n... 共 ${changedLines.length} 个改动/新增文件`
            : '';
        logger.warn('exitWorktree 拒绝移除：存在未提交改动', {
          slug,
          worktreePath,
          changedCount: changedLines.length,
        });
        return {
          success: false,
          type: 'error',
          error: `Worktree "${slug}" 存在未提交改动，拒绝移除（可用 remove=true 强制）`,
          message: `Worktree "${slug}" 存在未提交改动，请先 commit / stash / 生成 diff 后再退出；确需丢弃请传 remove=true：\n${preview}${more}`,
          reason: 'dirty_worktree',
        };
      }
    }

    const args = ['worktree', 'remove'];
    if (remove) args.push('--force');
    args.push('--', worktreePath);
    await git(args, removeCwd);

    logger.info(`Worktree 已移除: ${slug}${remove ? '（强制）' : ''}`);

    const mainRepo = mainRepoPath || chdirTarget;
    return {
      success: true,
      type: 'text',
      message: `Worktree "${slug}" 已移除${remove ? '（强制）' : ''}。已返回到主分支。`,
      data: {
        slug,
        previous_branch: currentBranch,
        main_repo_path: mainRepo ? resolve(mainRepo) : '',
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      type: 'error',
      error: `退出 worktree 失败: ${message}`,
      message: `退出 worktree 失败: ${message}`,
      reason: 'exit_failed',
    };
  }
}

/**
 * Phase 1.6：Handoff to Local——把 worktree 未提交改动回灌主项目并返回主仓库路径。
 *
 * - 不自动 merge/提交：`applyWorktreeToProject` 用 `git apply --3way`，冲突即失败；
 * - 失败时保留工作树与改动，调用方不得切换 cwd；
 * - 不删除工作树/分支（保留供检查或后续 clean exit）。
 */
export async function handoffWorktree(
  slug: string,
  cwd: string
): Promise<CommandResult> {
  if (!slug || slug.trim().length === 0) {
    return {
      success: false,
      type: 'error',
      error: 'slug 是必需的',
      message: '用法: /workspace handoff <slug>',
    };
  }
  try {
    const { stdout: worktreeList } = await git(
      ['worktree', 'list', '--porcelain'],
      cwd
    );
    const wanted = new Set([slug, `${slug}-worktree`]);
    // #2587：使用统一 canonical 路径键，兼容符号链接/junction 别名、尾斜杠与大小写
    const normMatch = (p: string): string => {
      let canonical = resolve(p);
      try {
        canonical = canonicalizeWorkspacePath(canonical);
      } catch {
        // 不存在路径保留词法归一
      }
      return canonical
        .replace(/[\\/]+$/, '')
        .replace(/\\/g, '/')
        .toLowerCase();
    };
    const requestedAbs = isAbsolute(slug) ? normMatch(slug) : null;
    const blocks = worktreeList.split(/\r?\n\s*\r?\n/);
    let mainRepoPath = '';
    let worktreePath = '';
    const candidates: string[] = [];
    for (const block of blocks) {
      const line = block.split(/\r?\n/).find((l) => l.startsWith('worktree '));
      if (!line) continue;
      const p = line.slice('worktree '.length).trim();
      if (!mainRepoPath) {
        mainRepoPath = p;
        continue;
      }
      if (requestedAbs) {
        if (normMatch(p) === requestedAbs) candidates.push(p);
      } else if (wanted.has(basename(p))) {
        candidates.push(p);
      }
    }
    if (candidates.length > 1) {
      return {
        success: false,
        type: 'error',
        error: `Worktree "${slug}" 匹配到多个同名工作树，已拒绝猜测`,
        message: `存在多个同名 worktree，无法唯一确定目标：${slug}`,
        reason: 'worktree_ambiguous',
      };
    }
    worktreePath = candidates[0] ?? '';
    if (!worktreePath || !existsSync(worktreePath)) {
      return {
        success: false,
        type: 'error',
        error: `Worktree "${slug}" 未找到`,
        message: `找不到 worktree "${slug}"。`,
        reason: 'worktree_not_found',
      };
    }
    if (!mainRepoPath) {
      return {
        success: false,
        type: 'error',
        error: '无法定位主仓库路径',
        message: '无法定位主仓库路径，未执行 handoff。',
      };
    }
    const mainRepoAbs = resolve(mainRepoPath);
    const applied = await applyWorktreeToProject(worktreePath, mainRepoPath);
    if (!applied.applied) {
      logger.warn('handoffWorktree: 回灌失败，保留工作树', {
        slug,
        worktreePath,
        error: applied.error,
      });
      return {
        success: false,
        type: 'error',
        error: `回灌主项目失败（工作树与改动保留）: ${applied.error ?? 'unknown'}`,
        message: `回灌主项目失败，工作树与改动已保留：${applied.error ?? 'unknown'}`,
        data: { diff: applied.diff ?? '' },
      };
    }
    return {
      success: true,
      type: 'text',
      message: `已将 worktree "${slug}" 的改动回灌主项目并切换到主仓库；工作树保留在 ${worktreePath}`,
      data: {
        main_repo_path: mainRepoAbs,
        worktree_path: worktreePath,
        diff: applied.diff ?? '',
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      type: 'error',
      error: `handoff 失败: ${message}`,
      message: `handoff 失败: ${message}`,
    };
  }
}

export default {
  /**
   * 执行会话子命令
   * @param subcommand 子命令名: enter | exit
   * @param args 命令参数
   * @param context 命令上下文
   */
  async execute(
    subcommand: string,
    args: string,
    context: CommandContext
  ): Promise<CommandResult> {
    const parts = args.trim().split(/\s+/);
    const slug = parts[0] || '';

    switch (subcommand) {
      case 'enter': {
        const branch = parts.slice(1).join(' ') || undefined;
        return await enterWorktree(slug, branch, context.cwd || process.cwd());
      }
      case 'exit': {
        const remove = args.includes('--force') || args.includes('--remove');
        return await exitWorktree(slug, remove, context.cwd || process.cwd());
      }
      default:
        return {
          success: false,
          type: 'error',
          error: `未知子命令: ${subcommand}`,
          message: `未知子命令: workspace ${subcommand}`,
        };
    }
  },
};
