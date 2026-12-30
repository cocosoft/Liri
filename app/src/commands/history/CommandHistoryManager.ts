/**
 * 命令历史记录管理器
 * 负责存储和管理命令历史
 */

import fs from 'fs';
import path from 'path';
import { resolvePyappHome } from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('CommandHistoryManager');

/**
 * 命令历史记录项
 */
export interface CommandHistoryItem {
  command: string;
  args: string;
  timestamp: number;
  success: boolean;
}

function isCommandHistoryItem(value: unknown): value is CommandHistoryItem {
  if (typeof value !== 'object' || value === null) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.command === 'string' &&
    typeof item.args === 'string' &&
    typeof item.timestamp === 'number' &&
    Number.isFinite(item.timestamp) &&
    typeof item.success === 'boolean'
  );
}

/** 将 limit / maxHistorySize 归一为非负整数；非法值按 0 处理 */
function normalizeHistoryLimit(limit: number): number {
  return Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
}

function cloneHistoryItem(item: CommandHistoryItem): CommandHistoryItem {
  return { ...item };
}

/**
 * 命令历史记录管理器
 */
export class CommandHistoryManager {
  private history: CommandHistoryItem[] = [];
  private historyPath: string;
  private maxHistorySize: number;

  /**
   * 构造函数
   * @param historyPath 历史记录文件路径
   * @param maxHistorySize 最大历史记录数量
   */
  constructor(
    historyPath: string = path.join(resolvePyappHome(), 'command_history.json'),
    maxHistorySize: number = 1000
  ) {
    this.historyPath = historyPath;
    this.maxHistorySize = normalizeHistoryLimit(maxHistorySize);
    this.loadHistory();
  }

  /**
   * 加载历史记录
   */
  private loadHistory(): void {
    try {
      // 确保目录存在
      const dir = path.dirname(this.historyPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      if (fs.existsSync(this.historyPath)) {
        const content = fs.readFileSync(this.historyPath, 'utf8');
        const parsed: unknown = JSON.parse(content);
        if (!Array.isArray(parsed)) {
          logger.warning('Failed to load command history:', {
            error: 'expected an array',
          });
          this.history = [];
          return;
        }
        this.history = parsed.filter(isCommandHistoryItem);
        this.trimHistory();
      }
    } catch (error) {
      logger.warning('Failed to load command history:', { error });
      this.history = [];
    }
  }

  /**
   * 按 maxHistorySize 裁剪内存历史（0 ⇒ 清空；超限保留最近 N 条）
   */
  private trimHistory(): void {
    if (this.maxHistorySize === 0) {
      this.history = [];
    } else if (this.history.length > this.maxHistorySize) {
      this.history = this.history.slice(-this.maxHistorySize);
    }
  }

  /**
   * 保存历史记录
   */
  private saveHistory(): void {
    try {
      // 确保目录存在
      const dir = path.dirname(this.historyPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      // 限制历史记录数量
      this.trimHistory();

      fs.writeFileSync(this.historyPath, JSON.stringify(this.history, null, 2));
    } catch (error) {
      logger.warning('Failed to save command history:', { error });
    }
  }

  /**
   * 添加命令历史
   * @param command 命令名称
   * @param args 命令参数
   * @param success 是否成功
   */
  addHistory(command: string, args: string, success: boolean = true): void {
    // issue #2508：写入侧与 loadHistory 同口径，非法条目拒绝写入内存/文件
    if (
      typeof command !== 'string' ||
      typeof args !== 'string' ||
      typeof success !== 'boolean'
    ) {
      logger.warning('Ignore invalid command history item', {
        commandType: typeof command,
        argsType: typeof args,
        successType: typeof success,
      });
      return;
    }
    const item: CommandHistoryItem = {
      command,
      args,
      timestamp: Date.now(),
      success,
    };

    this.history.push(item);
    this.saveHistory();
  }

  /**
   * 获取命令历史
   * @param limit 限制数量
   * @returns 命令历史记录
   */
  getHistory(limit: number = 100): CommandHistoryItem[] {
    const normalizedLimit = normalizeHistoryLimit(limit);
    if (normalizedLimit === 0) return [];
    return this.history.slice(-normalizedLimit).map(cloneHistoryItem);
  }

  /**
   * 搜索命令历史
   * @param query 搜索关键词
   * @param limit 限制数量
   * @returns 搜索结果
   */
  searchHistory(query: string, limit: number = 20): CommandHistoryItem[] {
    const normalizedLimit = normalizeHistoryLimit(limit);
    if (normalizedLimit === 0) return [];
    const lowerQuery = query.toLowerCase();
    return this.history
      .filter(
        (item) =>
          item.command.toLowerCase().includes(lowerQuery) ||
          item.args.toLowerCase().includes(lowerQuery)
      )
      .slice(-normalizedLimit)
      .map(cloneHistoryItem);
  }

  /**
   * 清除命令历史
   */
  clearHistory(): void {
    this.history = [];
    this.saveHistory();
  }

  /**
   * 获取最近的命令
   * @returns 最近的命令历史记录
   */
  getRecentCommand(): CommandHistoryItem | undefined {
    const item = this.history[this.history.length - 1];
    return item ? cloneHistoryItem(item) : undefined;
  }

  /**
   * 获取命令使用频率
   * @returns 命令使用频率统计
   */
  getCommandFrequency(): Record<string, number> {
    const frequency: Record<string, number> = {};

    for (const item of this.history) {
      if (Object.prototype.hasOwnProperty.call(frequency, item.command)) {
        frequency[item.command]++;
      } else {
        Object.defineProperty(frequency, item.command, {
          value: 1,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
    }

    return frequency;
  }
}

/**
 * 全局命令历史记录管理器实例
 */
export const commandHistoryManager = new CommandHistoryManager();
