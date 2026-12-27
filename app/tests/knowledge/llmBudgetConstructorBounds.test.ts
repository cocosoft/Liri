/**
 * Issue #1452：KnowledgeLLMBudget 显式非法预算回退默认。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeLLMBudget } from '@openliri/knowledge/KnowledgeLLMBudget';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kb-llm-budget-bounds-'));
});

afterEach(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeLLMBudget 构造预算校验', () => {
  it('负数/NaN/0 预算回退默认；正常消费不回归', () => {
    const b = new KnowledgeLLMBudget(Number.NaN, -5, join(dir, 'b1.json'));
    expect(Number.isFinite(b.usagePercent())).toBe(true);
    expect(b.usagePercent()).toBe(0);
    expect(b.hasRemaining()).toBe(true);

    const b2 = new KnowledgeLLMBudget(0, 0, join(dir, 'b2.json'));
    expect(b2.hasRemaining()).toBe(true);
    expect(b2.usagePercent()).toBe(0);

    const b3 = new KnowledgeLLMBudget(100, 100, join(dir, 'b3.json'));
    b3.consume(10, 'test');
    expect(b3.dailyUsed).toBe(10);
    expect(b3.hasRemaining()).toBe(true);
    expect(b3.usagePercent()).toBe(10);
  });
});
