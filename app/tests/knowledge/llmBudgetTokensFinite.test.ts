/**
 * Issue #1680：KnowledgeLLMBudget token 有限数字归一。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeLLMBudget } from '@openliri/knowledge/KnowledgeLLMBudget';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kb-llm-budget-tokens-'));
});

afterEach(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeLLMBudget token 有限归一', () => {
  it('Infinity/NaN/负数 token 归一 0；正常统计不回归', () => {
    const b = new KnowledgeLLMBudget(100, 100, join(dir, 'b.json'));
    b.consume(Infinity, 'x');
    expect(b.dailyUsed).toBe(0);
    expect(b.hasRemaining()).toBe(true);
    expect(b.estimate(Number.NaN)).toEqual({
      allowed: true,
      remainingDaily: 100,
    });
    expect(b.estimate(Infinity)).toEqual({
      allowed: true,
      remainingDaily: 100,
    });

    b.consume(30, 'ok');
    expect(b.dailyUsed).toBe(30);
    expect(b.estimate(20).allowed).toBe(true);
    expect(b.estimate(80).allowed).toBe(false);
  });
});
