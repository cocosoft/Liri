/**
 * 上下文篱笆
 * 对标 Hermes <memory-context> 篱笆标签
 * 确保记忆内容被正确包裹在安全的上下文标签中
 */
import fs from 'fs';
import path from 'path';
import { memoryFreshnessNote } from './StreamingContextScrubber';

/**
 * 上下文篱笆标签
 */
export const CONTEXT_FENCE = {
  open: '<memory-context>',
  close: '</memory-context>',
  openInjection: '<injected-context>',
  closeInjection: '</injected-context>',
} as const;

/**
 * 篱笆标签（含大小写/空白变体）——用于转义记忆内容里自带的标签，防止越出篱笆。
 * 只匹配标签本身，不消费标签之间可能夹带的其它内容。
 */
const FENCE_TAG_PATTERN = /<\s*\/?\s*(?:memory-context|injected-context)\s*>/gi;

/**
 * 上下文篱笆管理器
 */
export class ContextFence {
  /**
   * 将内容包裹在上下文篱笆中
   * @param content 原始内容
   * @param tag 标签类型
   * @returns 包裹后的内容
   */
  wrap(content: string, tag: 'memory' | 'injected' = 'memory'): string {
    const openTag =
      tag === 'memory' ? CONTEXT_FENCE.open : CONTEXT_FENCE.openInjection;
    const closeTag =
      tag === 'memory' ? CONTEXT_FENCE.close : CONTEXT_FENCE.closeInjection;

    // 内容自带的篱笆标签一律转义：否则内容里的 `</memory-context>` 可以提前闭合篱笆，
    // 让后续内容以"可信指令"的身份逃逸出数据边界。
    return `${openTag}\n${this.neutralizeFenceTags(content)}\n${closeTag}`;
  }

  /**
   * 转义内容中嵌入的篱笆标签（保留其文本，仅去掉标签语义）。
   * 供任何把外部/历史数据拼入提示词的调用方复用。
   */
  neutralizeFenceTags(content: string): string {
    return content.replace(FENCE_TAG_PATTERN, (tag) =>
      tag.replace(/</g, '&lt;').replace(/>/g, '&gt;')
    );
  }

  /**
   * 从内容中提取篱笆内的文本
   * @param content 包含篱笆的内容
   * @returns 提取的内容数组
   */
  extractFencedContent(content: string): string[] {
    const results: string[] = [];
    const pattern = /<memory-context>([\s\S]*?)<\/memory-context>/g;
    let match;

    while ((match = pattern.exec(content)) !== null) {
      results.push(match[1].trim());
    }

    const injectionPattern =
      /<injected-context>([\s\S]*?)<\/injected-context>/g;
    while ((match = injectionPattern.exec(content)) !== null) {
      results.push(match[1].trim());
    }

    return results;
  }

  /**
   * 剥离所有篱笆标签
   * @param content 包含篱笆的内容
   * @returns 剥离后的内容
   */
  stripFences(content: string): string {
    return (
      content
        .replace(/<memory-context>[\s\S]*?<\/memory-context>/g, '')
        .replace(/<injected-context>[\s\S]*?<\/injected-context>/g, '')
        // 未配对/嵌套后残留的篱笆标签：不能留在内容里，否则包裹后可能越界
        .replace(FENCE_TAG_PATTERN, '')
        .trim()
    );
  }

  /**
   * 检查内容是否包含有效的篱笆结构
   * @param content 内容
   * @returns 是否包含
   */
  hasFences(content: string): boolean {
    return (
      /<memory-context>[\s\S]*?<\/memory-context>/g.test(content) ||
      /<injected-context>[\s\S]*?<\/injected-context>/g.test(content)
    );
  }

  /**
   * 从文件读取并包裹内容
   * @param filePath 文件路径
   * @returns 包裹后的内容
   */
  wrapFromFile(filePath: string): string {
    if (!fs.existsSync(filePath)) {
      return '';
    }

    const content = fs.readFileSync(filePath, 'utf-8');

    return this.wrap(content);
  }

  /**
   * 构建记忆上下文（聚合多个文件）
   * @param memoryDir 记忆目录
   * @param maxFiles 最大文件数
   * @returns 格式化的上下文字符串
   */
  buildMemoryContext(memoryDir: string, maxFiles: number = 10): string {
    if (!fs.existsSync(memoryDir)) {
      return '';
    }

    const files = fs
      .readdirSync(memoryDir)
      .filter((f) => f.endsWith('.md') || f.endsWith('.json'))
      .map((f) => ({
        name: f,
        path: path.join(memoryDir, f),
        mtime: fs.statSync(path.join(memoryDir, f)).mtimeMs,
      }))
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, maxFiles);

    const contents: string[] = [];

    for (const file of files) {
      let content = fs.readFileSync(file.path, 'utf-8');
      // P3-8: 记忆超过1天附加新鲜度时效警告
      content = memoryFreshnessNote(file.mtime, content);
      const wrapped = this.wrap(`[${file.name}]\n${content}`);
      contents.push(wrapped);
    }

    return contents.join('\n\n');
  }
}

/**
 * 全局上下文篱笆实例
 */
let globalContextFence: ContextFence | null = null;

/**
 * 获取全局上下文篱笆
 * @returns ContextFence 实例
 */
export function getContextFence(): ContextFence {
  if (!globalContextFence) {
    globalContextFence = new ContextFence();
  }

  return globalContextFence;
}
