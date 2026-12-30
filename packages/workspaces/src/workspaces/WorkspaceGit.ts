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
 * Git Worktree 工作空间管理
 * 基于 git worktree 为 Agent 会话创建隔离的代码工作目录
 */
import { execFile as nodeExecFile } from 'child_process';
import { promisify } from 'util';
import { join } from 'path';
import { mkdirSync } from 'fs';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';
import { getLogger } from '@openliri/infra/monitoring';
import { createWorkspaceSnapshot } from './apply/WorkspaceSnapshot';
import { runGitSerialized } from './gitWriteLock';
import type { WorktreeInfo } from './types';

const logger = getLogger('workspaces:git');

/**
 * 外部命令执行（**异步**，阻塞源收敛 2026-10-04）。
 *
 * Phase 1.1：改为 `execFile('git', args[])` 数组参数（不经 shell），消除仓库路径/
 * 分支名含 shell 元字符时的命令注入面；与 `commands/session.ts` 的安全口径一致。
 */
const execFileAsync = promisify(nodeExecFile);

async function runGit(
  args: string[],
  cwd: string
): Promise<{ stdout: string; stderr: string }> {
  // #2623：共享 .git 的 git 操作串行化，避免 FETCH_HEAD/index.lock 并发争用
  return runGitSerialized(cwd, async () => {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      windowsHide: true,
    });
    return { stdout: String(stdout), stderr: String(stderr) };
  });
}

/** #2623：从全局 safe.directory 清理已移除 worktree 路径 */
async function clearSafeDirectory(worktreePath: string): Promise<void> {
  try {
    await runGit(
      ['config', '--global', '--unset-all', 'safe.directory', worktreePath],
      process.cwd()
    );
  } catch {
    // 条目不存在或配置不可写时忽略
  }
}

/**
 * WorkspaceGit 构造选项
 */
interface WorkspaceGitOptions {
  baseDir: string;
  /**
   * worktree / 分支的命名前缀（默认 `bridge`，保持既有行为）。
   *
   * 2026-10-20（U-02 v2 / P4）：AlwaysOn 用 `alwayson` ⇒ 目录 `alwayson-<id>`、
   * 分支 `alwayson/<id>`，与 Bridge 的 `bridge-*` 在 `git worktree list` 与
   * `git branch` 里可区分；清理也只按前缀回收自己的命名空间。
   */
  namePrefix?: string;
}

/**
 * Git Worktree 工作空间管理器
 * 保留 Map<sessionId, WorktreeInfo> 运行时状态结构，确保 Bridge 热迁移时无状态丢失
 */
export class WorkspaceGit {
  private readonly baseDir: string;
  /** 命名前缀（目录 `prefix-<id>` / 分支 `prefix/<id>`；默认 `bridge`） */
  private readonly namePrefix: string;
  private worktrees: Map<string, WorktreeInfo> = new Map();

  constructor(options: WorkspaceGitOptions) {
    this.baseDir = options.baseDir;
    this.namePrefix = options.namePrefix ?? 'bridge';
  }

  /**
   * 为指定会话创建 git worktree
   * @param sessionId 会话 ID
   * @returns worktree 信息
   */
  async createWorktree(sessionId: string): Promise<WorktreeInfo> {
    if (this.worktrees.has(sessionId)) {
      return this.worktrees.get(sessionId)!;
    }

    const safeId = this.safeFilenameId(sessionId);
    const worktreeName = `${this.namePrefix}-${safeId}`;

    const gitRoot = await this.getGitRoot();
    if (!gitRoot) {
      throw new AppError(
        'Not in a git repository',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    const worktreePath = join(gitRoot, '..', 'worktrees', worktreeName);
    // 分支与目录同源命名（`prefix/<id>`）；此前为 `bridge/bridge-<id>`（重复前缀，已统一）
    const worktreeBranch = `${this.namePrefix}/${safeId}`;

    let worktreeAdded = false;
    try {
      // G2（2026-08-31）：改用 node mkdirSync（跨平台）——原 execSync('mkdir -p')
      // 为 Unix 命令，在 Windows 的 execSync 环境失败，导致 worktree 创建不可用。
      mkdirSync(join(gitRoot, '..', 'worktrees'), { recursive: true });

      await runGit(
        ['worktree', 'add', '--detach', '--', worktreePath],
        gitRoot
      );
      worktreeAdded = true;
      await runGit(['checkout', '-b', worktreeBranch], worktreePath);

      const worktreeInfo: WorktreeInfo = {
        worktreePath,
        worktreeBranch,
        gitRoot,
        hookBased: false,
      };

      this.worktrees.set(sessionId, worktreeInfo);

      return worktreeInfo;
    } catch (error) {
      void handleError(
        error instanceof Error ? error : new Error(String(error)),
        { module: 'workspaces:git', action: 'createWorktree' }
      );
      this.removeWorktree(sessionId);
      // issue #1960：worktree 已创建但后续 checkout 失败时，清理已注册工作树
      if (worktreeAdded) {
        try {
          await runGit(
            ['worktree', 'remove', '--force', '--', worktreePath],
            gitRoot
          );
          await runGit(['branch', '-D', worktreeBranch], gitRoot);
        } catch (cleanupError) {
          logger.warn('createWorktree 失败后清理 worktree 失败', {
            sessionId,
            worktreePath,
            error:
              cleanupError instanceof Error
                ? cleanupError.message
                : String(cleanupError),
          });
        }
      }
      throw error;
    }
  }

  /**
   * 移除指定会话的 worktree
   * @param sessionId 会话 ID
   */
  async removeWorktree(
    sessionId: string,
    options?: { snapshot?: boolean }
  ): Promise<void> {
    const worktreeInfo = this.worktrees.get(sessionId);
    if (!worktreeInfo) {
      return;
    }

    try {
      // Phase 1.1/1.5：有未提交/未跟踪改动时默认保留工作树；显式 snapshot=true 时
      // 先创建快照 commit（落在工作树分支，可恢复成果）再走非 force 移除。
      const status = await runGit(
        ['status', '--porcelain'],
        worktreeInfo.worktreePath
      );
      if (status.stdout.trim().length > 0) {
        if (!options?.snapshot) {
          logger.warn('工作树存在未提交改动，保留工作树', {
            sessionId,
            worktreePath: worktreeInfo.worktreePath,
          });
          return;
        }
        try {
          const snapshot = await createWorkspaceSnapshot(
            worktreeInfo.worktreePath,
            `before-remove:${sessionId}`
          );
          logger.info('工作树移除前已创建快照', {
            sessionId,
            worktreePath: worktreeInfo.worktreePath,
            hash: snapshot.hash,
            branch: snapshot.branch,
          });
        } catch (snapshotError) {
          // @ignore-catch — 快照失败则保留工作树，避免数据丢失
          void handleError(
            snapshotError instanceof Error
              ? snapshotError
              : new Error(String(snapshotError)),
            {
              module: 'workspaces:git',
              action: 'snapshotBeforeRemove',
              context: { sessionId, worktreePath: worktreeInfo.worktreePath },
            }
          );
          logger.warn('工作树快照失败，保留工作树', {
            sessionId,
            worktreePath: worktreeInfo.worktreePath,
          });
          return;
        }
      }
      await runGit(
        ['worktree', 'remove', '--', worktreeInfo.worktreePath],
        worktreeInfo.gitRoot
      );
      await clearSafeDirectory(worktreeInfo.worktreePath);
      this.worktrees.delete(sessionId);
    } catch (error) {
      // @ignore-catch — 保留工作树与映射：清理失败不丢数据，记录错误后可重试/人工处理
      void handleError(
        error instanceof Error ? error : new Error(String(error)),
        {
          module: 'workspaces:git',
          action: 'removeWorktree',
          context: {
            sessionId,
            worktreePath: worktreeInfo.worktreePath,
          },
        }
      );
    }
  }

  /**
   * 获取指定会话的 worktree 信息
   * @param sessionId 会话 ID
   */
  getWorktreeInfo(sessionId: string): WorktreeInfo | undefined {
    return this.worktrees.get(sessionId);
  }

  /**
   * 清理所有 worktree
   */
  async clearAllWorktrees(): Promise<void> {
    for (const sessionId of this.worktrees.keys()) {
      await this.removeWorktree(sessionId);
    }
  }

  /**
   * 获取 Git 根目录
   */
  private async getGitRoot(): Promise<string | null> {
    try {
      const { stdout } = await runGit(
        ['rev-parse', '--show-toplevel'],
        this.baseDir
      );
      return stdout.trim();
    } catch {
      void handleError(new Error('getGitRoot'), {
        module: 'workspaces:git',
        action: 'getGitRoot',
      });
      return null;
    }
  }

  /**
   * 生成安全的文件名 ID
   */
  private safeFilenameId(sessionId: string): string {
    return sessionId.replace(/[^a-zA-Z0-9_-]/g, '-');
  }
}

/**
 * 创建 WorkspaceGit 实例
 * @param options 配置选项
 */
export function createWorkspaceGit(options: WorkspaceGitOptions): WorkspaceGit {
  return new WorkspaceGit(options);
}
