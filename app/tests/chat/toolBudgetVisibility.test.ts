/**
 * P2（2026-12-06）：工具轮次预算的**用户可见**读数。
 *
 * 背景：预算此前只活在日志与模型可见 steering 里，用户不知道还剩多少轮；
 * 本用例锁定 ≥80% 时收尾文案追加「已用 X/Y / 累计工具调用 N 次」，且与 `max_turns`
 * 专属触顶文案不重复。
 */
import { describe, expect, it } from 'bun:test';

import {
  resolveTerminationOutput,
  type TerminationOutputInput,
} from '../../src/chat/terminationOutput.js';

const base = (
  overrides: Partial<TerminationOutputInput>
): TerminationOutputInput => ({
  reason: 'completed',
  iteration: 1,
  maxIterations: 50,
  isLongTaskSignal: false,
  droppedToolCallsAtStop: 0,
  maxTotalDurationMs: 60_000,
  assistantMessageContent: '已完成。',
  ...overrides,
});

describe('P2 工具轮次预算可见', () => {
  it('≥80% ⇒ 追加轮次与累计工具调用读数，并给出收尾/编排出路', () => {
    const out = resolveTerminationOutput(
      base({
        toolBudget: { consumedTurns: 40, maxTurns: 50, toolCalls: 120 },
      })
    );
    expect(out.suffix).toContain('40/50');
    expect(out.suffix).toContain('80%');
    expect(out.suffix).toContain('累计工具调用 120 次');
    expect(out.suffix).toContain('/goal start');
  });

  it('<80% ⇒ 不打扰用户', () => {
    const out = resolveTerminationOutput(
      base({
        toolBudget: { consumedTurns: 39, maxTurns: 50, toolCalls: 100 },
      })
    );
    expect(out.suffix).not.toContain('累计工具调用');
  });

  it('max_turns ⇒ 只保留专属触顶文案（不重复追加）', () => {
    const out = resolveTerminationOutput(
      base({
        reason: 'max_turns',
        iteration: 50,
        maxIterations: 50,
        toolBudget: { consumedTurns: 50, maxTurns: 50, toolCalls: 200 },
      })
    );
    expect(out.suffix).toContain('最大工具轮次限制');
    expect(out.suffix).not.toContain('累计工具调用');
  });

  it('缺省读数 ⇒ 零行为变更', () => {
    const out = resolveTerminationOutput(base({}));
    expect(out.suffix).toBe('');
  });
});
