/**
 * Git状态服务
 * 实现Git状态注入到系统提示
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import path from 'path';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { configManager } from '@openliri/infra/config';
// `MAX_STATUS_CHARS` 统一到真源 `./GitDetector`（硬编码治理「同名常量」B3-2）。
import { MAX_STATUS_CHARS } from './GitDetector';

const logger = getLogger('context:git');

const execFileAsync = promisify(execFile);

/**
 * Git状态信息
 */
export interface GitStatusInfo {
  branch: string | null;
  mainBranch: string | null;
  status: string | null;
  recentCommits: string | null;
  userName: string | null;
}

/**
 * Git状态服务
 *
 * @deprecated P2-2（2026-12-05）：本实现**未接线**（全仓无业务消费者，且内部固定用
 * `process.cwd()`）；生效路径是 `context/promptSections/builtinSections.ts#gitContext`
 * （已按会话 cwd + TTL 缓存）。保留仅为可回滚存量，删除前须走 `code-deletion.md` CD01–CD07。
 */
export class GitContextService {
  private static instance: GitContextService;
  private cachedStatus: string | null = null;
  private cacheClearCallback: (() => void) | null = null;

  private constructor() {}

  /**
   * 获取单例实例
   */
  static getInstance(): GitContextService {
    if (!GitContextService.instance) {
      GitContextService.instance = new GitContextService();
    }
    return GitContextService.instance;
  }

  private async runGit(args: string[]): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync('git', args, {
        cwd: process.cwd(),
        encoding: 'utf-8',
        timeout: 10_000,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
      });
      return stdout.trim();
    } catch (error) {
      logger.warn('git 上下文命令执行失败', {
        args,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /**
   * 检查是否为Git仓库
   */
  async isGitRepository(): Promise<boolean> {
    return (await this.runGit(['rev-parse', '--is-inside-work-tree'])) === 'true';
  }

  /**
   * 获取当前分支
   */
  async getBranch(): Promise<string | null> {
    return this.runGit(['branch', '--show-current']);
  }

  /**
   * 获取默认分支（主分支；缺失/失败返回 null，不臆造 main）
   */
  async getDefaultBranch(): Promise<string | null> {
    const ref = await this.runGit([
      'symbolic-ref',
      '--short',
      'refs/remotes/origin/HEAD',
    ]);
    if (!ref) return null;
    return ref.replace(/^origin\//, '') || null;
  }

  /**
   * 获取Git状态（简短格式；失败返回 null，不伪装 clean）
   */
  async getStatus(): Promise<string | null> {
    return this.runGit(['--no-optional-locks', 'status', '--short']);
  }

  /**
   * 获取最近提交
   */
  async getRecentCommits(count: number = 5): Promise<string | null> {
    const safeCount =
      Number.isFinite(count) && count > 0 ? Math.floor(count) : 5;
    return this.runGit([
      '--no-optional-locks',
      'log',
      '--oneline',
      '-n',
      String(safeCount),
    ]);
  }

  /**
   * 获取Git用户名
   */
  async getUserName(): Promise<string | null> {
    const name = await this.runGit(['config', 'user.name']);
    return name || null;
  }

  /**
   * 获取完整的Git状态信息
   */
  async getGitStatus(): Promise<GitStatusInfo | null> {
    // 检查是否为测试环境
    if (configManager.env('NODE_ENV') === 'test') {
      return null;
    }

    try {
      const isGit = await this.isGitRepository();
      if (!isGit) {
        return null;
      }

      const [branch, mainBranch, status, recentCommits, userName] =
        await Promise.all([
          this.getBranch(),
          this.getDefaultBranch(),
          this.getStatus(),
          this.getRecentCommits(),
          this.getUserName(),
        ]);

      return {
        branch: branch ?? null,
        mainBranch: mainBranch ?? null,
        status,
        recentCommits,
        userName,
      };
    } catch (error) {
      await handleError(error, { module: 'context:git', action: 'get_status' });
      return null;
    }
  }

  /**
   * 格式化为系统提示
   */
  formatAsSystemPrompt(gitStatus: GitStatusInfo): string {
    const { branch, mainBranch, status, recentCommits, userName } = gitStatus;

    // 截断过长的状态（失败 null 不映射为 clean）
    const statusText =
      status === null
        ? '(unknown: git status failed)'
        : status || '(clean)';
    const truncatedStatus =
      statusText.length > MAX_STATUS_CHARS
        ? statusText.substring(0, MAX_STATUS_CHARS) +
          '\n... (truncated because it exceeds 2k characters. If you need more information, run "git status" using BashTool)'
        : statusText;

    const parts: string[] = [
      `This is the git status at the start of the conversation. Note that this status is a snapshot in time, and will not update during the conversation.`,
      `Current branch: ${branch ?? 'unknown'}`,
      `Main branch (you will usually use this for PRs): ${mainBranch ?? 'unknown'}`,
    ];

    if (userName) {
      parts.push(`Git user: ${userName}`);
    }

    parts.push(
      `Status:\n${truncatedStatus}`,
      `Recent commits:\n${
        recentCommits === null
          ? '(unknown: git log failed)'
          : recentCommits || 'No commits'
      }`
    );

    return parts.join('\n\n');
  }

  /**
   * 获取Git状态作为系统提示
   */
  async getGitStatusAsSystemPrompt(): Promise<string | null> {
    const gitStatus = await this.getGitStatus();
    if (!gitStatus) {
      return null;
    }
    return this.formatAsSystemPrompt(gitStatus);
  }

  /**
   * 设置缓存清除回调
   */
  setCacheClearCallback(callback: () => void): void {
    this.cacheClearCallback = callback;
  }

  /**
   * 清除缓存
   */
  clearCache(): void {
    this.cachedStatus = null;
    this.cacheClearCallback?.();
  }
}

/**
 * 获取Git上下文服务实例
 */
export function getGitContextService(): GitContextService {
  return GitContextService.getInstance();
}

/**
 * 获取Git状态（便捷函数）
 */
export async function fetchGitStatus(): Promise<string | null> {
  const service = getGitContextService();
  return service.getGitStatusAsSystemPrompt();
}

/**
 * 获取Git状态信息（便捷函数）
 */
export async function fetchGitStatusInfo(): Promise<GitStatusInfo | null> {
  const service = getGitContextService();
  return service.getGitStatus();
}
