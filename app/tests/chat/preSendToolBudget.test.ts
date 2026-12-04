/**
 * 工具定义预算判定（2026-12-04，真机 `session_mx750bpp9ba2bf2918`）
 *
 * 旧判定 `窗口 × 0.6` 会在估算偏高时误删工具 ⇒ 模型只能回一次正文（"只回复一次"）。
 * 新判定：消息 + 工具必须装进「窗口 − 输出预留」才保留工具。
 */
import { describe, expect, it } from 'bun:test';

import { resolveToolBudget } from '../../src/chat/orchestrator/preSendContextProtection';

describe('resolveToolBudget', () => {
  it('128k 窗口 → 扣除 10% 输出预留', () => {
    expect(resolveToolBudget(128_000)).toBe(115_200);
    expect(resolveToolBudget(128_000, 8_192)).toBe(115_200);
  });

  it('★ 真机会话量级（估算 84,889 + 工具 1,062）⇒ 不再误删工具', () => {
    const budget = resolveToolBudget(128_000, 8_192);
    expect(84_889 + 1_062).toBeLessThan(budget);
  });

  it('确实装不下（115,000 + 1,062）⇒ 仍应移除工具', () => {
    const budget = resolveToolBudget(128_000, 8_192);
    expect(115_000 + 1_062).toBeGreaterThan(budget);
  });

  it('小窗口保留原语义：8k 窗口装不下 12k 工具集', () => {
    const budget = resolveToolBudget(8_192);
    expect(budget).toBe(7_373);
    expect(12_000).toBeGreaterThan(budget);
  });

  it('maxTokens 大于 10% 窗口时以 maxTokens 为准', () => {
    expect(resolveToolBudget(32_000, 16_000)).toBe(16_000);
  });
});
