/**
 * 用户上下文收集服务
 * 提供用户级别的上下文信息收集功能
 * 参考CC源码: cc_code/backend/context.ts
 */

import { readFile, access } from 'fs/promises';
import { join } from 'path';
import { constants } from 'fs';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { TTLCache } from '@openliri/infra/utils/cache';
import { configManager } from '@openliri/infra/config';
// #2546：上下文文件读取前做真实路径包含校验（拒绝符号链接/junction 越界）
import { resolveContainedRealPath } from '@openliri/infra/environment';

const logger = getLogger('context:userContext');

/**
 * 用户上下文信息
 */
export interface UserContextInfo {
  claudeMd?: string;
  currentDate: string;
  userName?: string;
  userEmail?: string;
  projectPath?: string;
}

/**
 * 用户上下文服务类
 */
export class UserContextService {
  private static instance: UserContextService;
  private cache: TTLCache<unknown>;

  private constructor() {
    this.cache = new TTLCache(100, 60000);
  }

  /**
   * 获取单例实例
   */
  static getInstance(): UserContextService {
    if (!UserContextService.instance) {
      UserContextService.instance = new UserContextService();
    }
    return UserContextService.instance;
  }

  /**
   * 检查文件是否存在
   * @param filePath 文件路径
   * @returns 是否存在
   */
  private async fileExists(filePath: string): Promise<boolean> {
    try {
      await access(filePath, constants.R_OK);
      return true;
    } catch {
      // @ignore-catch: file stat failure
      return false;
    }
  }

  /**
   * 读取文件内容
   * @param filePath 文件路径
   * @returns 文件内容
   */
  private async readFileContent(
    filePath: string,
    rootDir: string
  ): Promise<string | null> {
    try {
      // #2546：真实路径必须落在工作区内，越界（符号链接/junction 指向根外）直接跳过
      const real = resolveContainedRealPath(rootDir, filePath);
      if (!real) {
        return null;
      }
      if (!(await this.fileExists(real))) {
        return null;
      }
      const content = await readFile(real, 'utf-8');
      return content.trim();
    } catch (error) {
      await handleError(error, { module: 'context:user', action: 'read_file' });
      return null;
    }
  }

  /**
   * 查找Liri.md文件
   * @param startDir 起始目录
   * @returns Liri.md文件路径（真实路径，且必须位于 `startDir` 内）
   */
  private async findClaudeMd(startDir: string): Promise<string | null> {
    const claudeMdNames = ['Liri.md', 'liri.md', 'LIRI.md'];

    for (const name of claudeMdNames) {
      // #2546：只接受落在起始目录内的真实路径
      const real = resolveContainedRealPath(startDir, join(startDir, name));
      if (real && (await this.fileExists(real))) {
        return real;
      }
    }

    return null;
  }

  /**
   * 获取claude.md内容
   * @param cwd 工作目录
   * @returns claude.md内容
   */
  async getClaudeMdContent(cwd?: string): Promise<string | null> {
    const workingDir = cwd || process.cwd();

    if (configManager.env('PY_APP_DISABLE_MDS') === 'true') {
      return null;
    }

    const claudeMdPath = await this.findClaudeMd(workingDir);
    if (!claudeMdPath) {
      return null;
    }

    return this.readFileContent(claudeMdPath, workingDir);
  }

  /**
   * 获取当前日期
   * @returns ISO格式的日期字符串
   */
  getCurrentDate(): string {
    const now = new Date();
    return now.toISOString().split('T')[0];
  }

  /**
   * 获取用户上下文
   * @param cwd 工作目录
   * @returns 用户上下文信息
   */
  async getUserContext(cwd?: string): Promise<UserContextInfo> {
    const cacheKey = `user_context_${cwd || 'default'}`;
    const cached = this.getFromCache<UserContextInfo>(cacheKey);
    if (cached) {
      return cached;
    }

    const workingDir = cwd || process.cwd();
    const claudeMd = await this.getClaudeMdContent(workingDir);

    const context: UserContextInfo = {
      currentDate: `Today's date is ${this.getCurrentDate()}.`,
      projectPath: workingDir,
    };

    if (claudeMd) {
      context.claudeMd = claudeMd;
    }

    this.setCache(cacheKey, context);
    return context;
  }

  /**
   * 格式化用户上下文为字符串
   * @param userContext 用户上下文信息
   * @returns 格式化后的字符串
   */
  formatUserContext(userContext: UserContextInfo): string {
    const parts: string[] = [];

    if (userContext.claudeMd) {
      parts.push(userContext.claudeMd);
    }

    parts.push(userContext.currentDate);

    return parts.join('\n\n');
  }

  /**
   * 清除缓存
   */
  clearCache(): void {
    this.cache.clear();
  }

  /**
   * 从缓存获取值
   */
  private getFromCache<T>(key: string): T | null {
    return this.cache.get(key) as T | null;
  }

  /**
   * 设置缓存
   */
  private setCache(key: string, value: unknown): void {
    this.cache.set(key, value);
  }
}

/**
 * 导出单例
 */
export const userContextService = UserContextService.getInstance();
