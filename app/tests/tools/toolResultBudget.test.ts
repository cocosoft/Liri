import { describe, expect, it } from 'bun:test';

import {
  applyToolResultBudget,
  type ToolResultBudget,
} from '../../src/tools/services/ToolResultBudget';

function apply(content: string, budget: ToolResultBudget) {
  return applyToolResultBudget({ content } as never, budget);
}

describe('applyToolResultBudget 小上限截断', () => {
  it('maxChars=10 时截断结果不超过预算', () => {
    const result = apply('x'.repeat(100), {
      maxChars: 10,
      maxTokens: 100,
      enableTruncation: true,
    });

    expect(result.content?.length ?? 0).toBeLessThanOrEqual(10);
  });

  it('maxChars 为 0 或负数时返回空串', () => {
    for (const maxChars of [0, -1]) {
      const result = apply('x'.repeat(10), {
        maxChars,
        maxTokens: 100,
        enableTruncation: true,
      });
      expect(result.content).toBe('');
    }
  });

  it('maxTokens=1 时按目标字符数 4 截断', () => {
    const result = apply('x'.repeat(100), {
      maxChars: 1000,
      maxTokens: 1,
      enableTruncation: true,
    });

    expect(result.content?.length ?? 0).toBeLessThanOrEqual(4);
  });

  it('正常大预算仍截断到上限并保留标记', () => {
    const result = apply('x'.repeat(300), {
      maxChars: 100,
      maxTokens: 1000,
      enableTruncation: true,
    });

    expect(result.content?.length ?? 0).toBeLessThanOrEqual(100);
    expect(result.content?.endsWith('\n... [truncated]')).toBe(true);
  });

  it('enableTruncation=false 时保留原文且不标记截断', () => {
    const original = 'x'.repeat(300);
    const result = apply(original, {
      maxChars: 10,
      maxTokens: 100,
      enableTruncation: false,
    });

    expect(result.content).toBe(original);
    expect(result.truncated).toBe(false);
  });
});
