/**
 * 记忆内容净化器（3 层清理）
 * 对标 Hermes sanitize_context 3 层清理机制
 */
import { getContextFence } from './ContextFence';
import {
  redactSecretsFully,
  scanMemoryContent,
} from './scanners/MemorySecretScanner';

/**
 * 净化层级
 */
export type SanitizeLevel = 'basic' | 'standard' | 'strict';

/**
 * 净化结果
 */
export interface SanitizeResult {
  output: string;
  changed: boolean;
  removedLines: number;
  warnings: string[];
}

/**
 * 记忆净化器
 */
export class MemorySanitizer {
  /**
   * 3 层净化
   * @param content 原始内容
   * @param level 净化层级
   * @returns 净化结果
   */
  sanitize(content: string, level: SanitizeLevel = 'standard'): SanitizeResult {
    let output = content;
    const warnings: string[] = [];
    let removedLines = 0;

    const lineCountBefore = output.split('\n').length;

    output = this.sanitizeBasic(output, level, warnings);

    if (level === 'standard' || level === 'strict') {
      output = this.sanitizeStandard(output, warnings);
    }

    if (level === 'strict') {
      output = this.sanitizeStrict(output, warnings);
    }

    const lineCountAfter = output.split('\n').length;
    removedLines = Math.max(0, lineCountBefore - lineCountAfter);

    return {
      output,
      changed: content !== output,
      removedLines,
      warnings,
    };
  }

  /**
   * 第 1 层：基础清理
   * 移除空行、控制字符、过长的行
   */
  private sanitizeBasic(
    content: string,
    _level: SanitizeLevel,
    warnings: string[]
  ): string {
    let result = content;

    const ctrlCharCount = (
      result.match(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g) || []
    ).length;
    if (ctrlCharCount > 0) {
      result = result.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
      warnings.push(`移除了 ${ctrlCharCount} 个控制字符`);
    }

    const lines = result.split('\n');
    const cleanedLines = lines.filter((line) => {
      if (line.length > 5000) {
        warnings.push(`截断了过长行（${line.length} 字符）`);
        return false;
      }

      return true;
    });

    result = cleanedLines.join('\n');

    result = result.replace(/\n{3,}/g, '\n\n');

    return result;
  }

  /**
   * 第 2 层：标准清理
   * 移除已知的敏感模式和潜在危害内容
   */
  private sanitizeStandard(content: string, warnings: string[]): string {
    let result = content;

    // GitHub #419：复用 SecretScanner 统一规则源（含 sk-proj/PEM 等），避免硬编码漂移
    const scan = scanMemoryContent(result);
    if (scan.hasSecrets) {
      result = redactSecretsFully(result, '[敏感信息已移除]').text;
      warnings.push(`移除了 ${scan.matches.length} 个敏感信息`);
    }

    result = this.stripNestedFencesNormalized(result);

    return result;
  }

  /**
   * 第 3 层：严格清理
   * 额外检查和限制
   */
  private sanitizeStrict(content: string, warnings: string[]): string {
    let result = content;

    const urlCount = (result.match(/https?:\/\/[^\s]+/g) || []).length;
    if (urlCount > 20) {
      // `replace` 回调的第 2 个参数是匹配偏移量（字符下标），不是匹配序号；
      // 必须自行计数，才能稳定保留前 20 个 URL、只脱敏其余部分。
      let urlIndex = 0;
      result = result.replace(/https?:\/\/[^\s]+/g, (match) => {
        urlIndex += 1;
        return urlIndex <= 20 ? match : '[URL 已移除]';
      });
      warnings.push(`截断了 ${urlCount - 20} 个 URL`);
    }

    const lineCount = result.split('\n').length;
    const maxLines = 200;
    if (lineCount > maxLines) {
      const lines = result.split('\n');
      result = lines.slice(0, maxLines).join('\n');
      warnings.push(
        `截断了 ${lineCount - maxLines} 行（超过 ${maxLines} 行限制）`
      );
    }

    return result;
  }

  /**
   * 剥离嵌套篱笆
   */
  private stripNestedFencesNormalized(content: string): string {
    return getContextFence().stripFences(content);
  }

  /**
   * 创建安全的提示内容
   * @param memoryContext 记忆上下文
   * @param level 净化层级
   * @returns 安全的提示内容
   */
  createSafePromptContent(
    memoryContext: string,
    level: SanitizeLevel = 'standard'
  ): string {
    const result = this.sanitize(memoryContext, level);

    if (result.changed) {
      result.output = `[已清理记忆上下文，移除 ${result.removedLines} 行]\n\n${result.output}`;
    }

    return getContextFence().wrap(result.output);
  }
}
