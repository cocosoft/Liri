/**
 * 命令历史模块
 * 管理CLI命令历史记录
 */

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { join } from 'path';
import { resolvePyappHome } from '@openliri/infra/environment';
import { handleError } from '@openliri/infra/error';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('cli:history');

export interface HistoryOptions {
  maxItems?: number;
  historyFile?: string;
}

function normalizeMaxItems(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.floor(value))
    : 0;
}

export class CommandHistory {
  private history: string[] = [];
  private options: HistoryOptions;
  private historyFile: string;
  private maxItems: number;

  constructor(options?: HistoryOptions) {
    this.options = {
      maxItems: 1000,
      historyFile: join(resolvePyappHome(), 'history'),
      ...options,
    };
    this.historyFile = this.options.historyFile!;
    this.maxItems = normalizeMaxItems(this.options.maxItems);
    this.options.maxItems = this.maxItems;
    this.loadHistory();
  }

  /**
   * 加载历史记录
   */
  private loadHistory(): void {
    try {
      if (existsSync(this.historyFile)) {
        const content = readFileSync(this.historyFile, 'utf-8');
        const lines = content.split('\n').filter((line) => line.trim());
        this.history = this.maxItems === 0 ? [] : lines.slice(-this.maxItems);
      }
    } catch {
      this.history = [];
    }
  }

  /**
   * 保存历史记录
   */
  private saveHistory(): void {
    try {
      const content = this.history.join('\n');
      writeFileSync(this.historyFile, content, 'utf-8');
    } catch (err) {
      // 忽略保存错误

      handleError(err, { module: 'cli:history', action: 'saveHistory' });
    }
  }

  /**
   * 添加命令到历史记录
   */
  add(command: string): void {
    if (!command.trim()) return;

    // 避免重复连续命令
    if (this.history[this.history.length - 1] === command) return;

    this.history.push(command);

    // 保持历史记录在最大数量以内（#1968：maxItems=0 时不保留）
    if (this.maxItems === 0) {
      this.history = [];
    } else if (this.history.length > this.maxItems) {
      this.history = this.history.slice(-this.maxItems);
    }

    this.saveHistory();
  }

  /**
   * 获取历史记录
   */
  getHistory(): string[] {
    return [...this.history];
  }

  /**
   * 获取指定索引的历史命令
   */
  get(index: number): string | undefined {
    return this.history[index];
  }

  /**
   * 获取最近的命令
   */
  getRecent(count: number): string[] {
    const normalizedCount =
      typeof count === 'number' && Number.isFinite(count)
        ? Math.max(0, Math.floor(count))
        : 0;
    if (normalizedCount === 0) return [];
    return this.history.slice(-normalizedCount);
  }

  /**
   * 搜索历史记录
   */
  search(pattern: string): string[] {
    let regex: RegExp;
    try {
      regex = new RegExp(pattern, 'i');
    } catch (err) {
      logger.warn('非法历史搜索正则，返回空结果', {
        pattern,
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
    return this.history.filter((command) => regex.test(command));
  }

  /**
   * 清除历史记录
   */
  clear(): void {
    this.history = [];
    this.saveHistory();
  }

  /**
   * 获取历史记录数量
   */
  getLength(): number {
    return this.history.length;
  }

  /**
   * 获取历史记录中的唯一命令
   */
  getUniqueCommands(): string[] {
    return [...new Set(this.history)].reverse();
  }

  /**
   * 生成命令建议
   */
  getSuggestions(prefix: string): string[] {
    const lower = prefix.toLowerCase();
    const unique = this.getUniqueCommands();
    return unique
      .filter((cmd) => cmd.toLowerCase().startsWith(lower))
      .slice(0, 10);
  }
}

/**
 * 创建命令历史实例
 */
export function createCommandHistory(options?: HistoryOptions): CommandHistory {
  return new CommandHistory(options);
}

/**
 * 全局命令历史实例
 */
export const commandHistory = createCommandHistory();
