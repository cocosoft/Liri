/**
 * KnowledgeLLMBudget.estimate 同时检查小时预算回归（issue #2214）。
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeLLMBudget } from '@openliri/knowledge/KnowledgeLLMBudget';

describe('KnowledgeLLMBudget.estimate 小时预算（issue #2214）', () => {
  it('日预算足够但小时预算不足时拒绝', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-budget-'));
    try {
      const budget = new KnowledgeLLMBudget(1000, 50, join(dir, 'budget.json'));
      expect(budget.estimate(40).allowed).toBe(true);
      budget.consume(30, 'test');
      expect(budget.estimate(30).allowed).toBe(false);
      expect(budget.estimate(10).allowed).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
