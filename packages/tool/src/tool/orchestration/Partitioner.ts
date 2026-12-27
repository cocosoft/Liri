/**
 * 工具调用分区器
 * 根据工具类型将工具调用分区为并发安全组和串行执行组
 */

import type { ToolUseBlock } from '@openliri/service/session/types/ToolUseBlock';
import type { ToolCallPartition } from './types';
import { isConcurrencySafe } from './types';

/**
 * 工具调用分区器
 */
export class ToolCallPartitioner {
  /**
   * 将工具调用分区为并发安全组和串行执行组。
   *
   * 分区顺序严格保持输入顺序：仅连续的并发安全（只读/搜索）调用会合并为同一
   * 并发分区；串行/写入/其它调用保持原相对位置，避免读写依赖被重排。
   * @param toolUseMessages 工具调用消息列表
   * @param context 工具使用上下文
   * @returns 分区列表
   */
  partition(
    toolUseMessages: ToolUseBlock[],
    context?: any
  ): ToolCallPartition[] {
    const partitions: ToolCallPartition[] = [];

    for (const block of toolUseMessages) {
      const concurrencySafe = isConcurrencySafe(block.name);
      const last = partitions[partitions.length - 1];
      if (last && last.isConcurrencySafe === concurrencySafe) {
        last.blocks.push(block);
      } else {
        partitions.push({
          isConcurrencySafe: concurrencySafe,
          blocks: [block],
        });
      }
    }

    return partitions;
  }

  /**
   * 获取可以并发执行的工具调用
   * @param toolUseMessages 工具调用消息列表
   * @returns 可并发执行的工具调用
   */
  getConcurrentBlocks(toolUseMessages: ToolUseBlock[]): ToolUseBlock[] {
    return toolUseMessages.filter((block) => isConcurrencySafe(block.name));
  }

  /**
   * 获取需要串行执行的工具调用
   * @param toolUseMessages 工具调用消息列表
   * @returns 需要串行执行的工具调用
   */
  getSerialBlocks(toolUseMessages: ToolUseBlock[]): ToolUseBlock[] {
    return toolUseMessages.filter((block) => !isConcurrencySafe(block.name));
  }

  /**
   * 判断是否所有工具调用都可以并发执行
   * @param toolUseMessages 工具调用消息列表
   * @returns 是否全部可并发
   */
  canAllConcurrent(toolUseMessages: ToolUseBlock[]): boolean {
    return toolUseMessages.every((block) => isConcurrencySafe(block.name));
  }

  /**
   * 判断是否所有工具调用都需要串行执行
   * @param toolUseMessages 工具调用消息列表
   * @returns 是否全部需串行
   */
  mustAllSerial(toolUseMessages: ToolUseBlock[]): boolean {
    return toolUseMessages.every((block) => !isConcurrencySafe(block.name));
  }
}

/**
 * 创建工具调用分区器实例
 * @returns 工具调用分区器实例
 */
export function createToolCallPartitioner(): ToolCallPartitioner {
  return new ToolCallPartitioner();
}

/**
 * 分区工具调用的便捷函数
 * @param toolUseMessages 工具调用消息列表
 * @param context 工具使用上下文
 * @returns 分区列表
 */
export function partitionToolCalls(
  toolUseMessages: ToolUseBlock[],
  context?: any
): ToolCallPartition[] {
  const partitioner = new ToolCallPartitioner();
  return partitioner.partition(toolUseMessages, context);
}
