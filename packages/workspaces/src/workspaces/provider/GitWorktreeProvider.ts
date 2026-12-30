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
 * GitWorktreeProvider — git worktree 隔离（G2，priority 1）
 *
 * 复用 WorkspaceGit（创建/移除 worktree）+ WorkspaceApply（diff 回灌）。
 * isApplicable：是 git 仓库且（可选）工作区干净。
 */
import { spawn } from 'child_process';
import { resolve as resolvePath } from 'path';
import { WorkspaceGit } from '../WorkspaceGit';
import { applyWorktreeToProject } from '../apply/WorkspaceApply';
import { runGitSerialized } from '../gitWriteLock';
import type {
  WorkspaceHandle,
  WorkspacePrepareInput,
  WorkspaceProvider,
  WorkspacePublishOutput,
} from './WorkspaceProvider';

export interface GitWorktreeProviderOptions {
  /** 主项目根目录（prepare 输入）；worktree 创建基于该仓库 */
  projectRoot: string;
  /** 工作区脏时拒绝 prepare（默认 true，对齐 PilotDeck refuseDirty） */
  refuseDirty?: boolean;
  gitBin?: string;
  /**
   * worktree / 分支命名前缀（默认 `bridge`）。
   * 2026-10-20（U-02 v2 / P4）：AlwaysOn 传 `alwayson`，与 Bridge 命名空间分离。
   */
  namePrefix?: string;
}

export class GitWorktreeProvider implements WorkspaceProvider {
  readonly id = 'git-worktree' as const;
  readonly priority = 1;

  /** 复用同一 WorkspaceGit 实例（createWorktree/removeWorktree 共享 Map，dispose 才能命中） */
  private readonly git: WorkspaceGit;

  constructor(private readonly options: GitWorktreeProviderOptions) {
    this.git = new WorkspaceGit({
      baseDir: options.projectRoot,
      namePrefix: options.namePrefix,
    });
  }

  private get gitBin(): string {
    return this.options.gitBin ?? 'git';
  }

  /** issue #2593：校验/准备必须绑定同一项目根，避免在 A 建 worktree 回灌到 B */
  private isSameProjectRoot(projectRoot: string): boolean {
    const normalize = (value: string): string => {
      const resolved = resolvePath(value);
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    return normalize(projectRoot) === normalize(this.options.projectRoot);
  }

  async isApplicable(projectRoot: string): Promise<boolean> {
    if (!this.isSameProjectRoot(projectRoot)) return false;
    try {
      const top = await this.runGit([
        '-C',
        projectRoot,
        'rev-parse',
        '--show-toplevel',
      ]);
      if (top.exitCode !== 0 || !top.stdout.trim()) return false;
      const head = await this.runGit(['-C', projectRoot, 'rev-parse', 'HEAD']);
      if (head.exitCode !== 0) return false;
      if (this.options.refuseDirty !== false) {
        const status = await this.runGit([
          '-C',
          projectRoot,
          'status',
          '--porcelain',
        ]);
        if (status.exitCode !== 0 || status.stdout.trim().length > 0) {
          return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  async prepare(input: WorkspacePrepareInput): Promise<WorkspaceHandle> {
    if (!this.isSameProjectRoot(input.projectRoot)) {
      throw new Error(
        `GitWorktreeProvider projectRoot mismatch: provider=${this.options.projectRoot}, input=${input.projectRoot}`
      );
    }
    const info = await this.git.createWorktree(input.runId);
    return {
      runId: input.runId,
      projectKey: input.projectRoot,
      strategy: this.id,
      cwd: info.worktreePath,
      metadata: {
        gitRoot: info.gitRoot,
        worktreeBranch: info.worktreeBranch,
      },
    };
  }

  async publish(handle: WorkspaceHandle): Promise<WorkspacePublishOutput> {
    const result = await applyWorktreeToProject(
      handle.cwd,
      handle.projectKey,
      this.gitBin
    );
    if (!result.applied) {
      throw new Error(result.error ?? 'applyWorktreeToProject failed');
    }
    return { diff: result.diff };
  }

  async dispose(
    handle: WorkspaceHandle,
    options: { keep: boolean }
  ): Promise<void> {
    if (options.keep) return;
    await this.git.removeWorktree(handle.runId);
    // Phase 1.5：分支默认保留（对齐 DSH/Codex：清理检出不删除分支/提交）。
  }

  private runGit(args: string[]): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
  }> {
    // #2578：隐藏 Windows 窗口并设置超时；#2623：共享 .git 写操作按项目根串行化
    return runGitSerialized(
      this.options.projectRoot,
      () =>
        new Promise((resolvePromise) => {
          const child = spawn(this.gitBin, args, {
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          });
          let stdout = '';
          let stderr = '';
          let settled = false;
          const finish = (result: {
            exitCode: number;
            stdout: string;
            stderr: string;
          }) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolvePromise(result);
          };
          const timer = setTimeout(() => {
            try {
              if (process.platform === 'win32' && child.pid) {
                spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
                  windowsHide: true,
                  stdio: 'ignore',
                }).on('error', () => {});
              } else {
                child.kill('SIGKILL');
              }
            } catch {
              // ignore kill failure
            }
            finish({
              exitCode: 124,
              stdout,
              stderr: stderr || 'git command timed out',
            });
          }, 30_000);
          child.stdout?.on('data', (c) => (stdout += c.toString('utf-8')));
          child.stderr?.on('data', (c) => (stderr += c.toString('utf-8')));
          child.on('error', (e) =>
            finish({ exitCode: -1, stdout, stderr: e.message })
          );
          child.on('close', (code) =>
            finish({ exitCode: code ?? -1, stdout, stderr })
          );
        })
    );
  }
}
