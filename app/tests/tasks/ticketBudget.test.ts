/**
 * Ticket 用量累计（P34 收尾，2026-11-02；USD 口径 A，2026-11-29）
 *
 * 覆盖：
 * ① tokens 有效 ⇒ 累加 `budgetUsedTokens` / `costTokens`（不覆盖上一轮）；
 * ② 本轮有成本事实 ⇒ 累加 `budgetUsedUsd`；
 * ③ 缺失 / 0 / NaN / Infinity ⇒ **不写** `budgetUsedUsd`（不臆造）；
 * ④ 只有成本没有 tokens（或反之）⇒ 只写有事实的那一半；
 * ⑤ 两者都无事实 ⇒ `undefined`（调用方据此不写任何字段）。
 */
import { describe, it, expect } from 'bun:test';

import { accumulateTicketUsage } from '../../src/tasks/autonomy/ticketBudget';

describe('accumulateTicketUsage', () => {
  it('tokens 有效 ⇒ 累加 tokens（跨轮累计而非覆盖）', () => {
    expect(
      accumulateTicketUsage({ budgetUsedTokens: 100, costTokens: 100 }, 25)
    ).toEqual({ budgetUsedTokens: 125, costTokens: 125 });
  });

  it('tokens + costUsd ⇒ 三个字段一起累加', () => {
    expect(
      accumulateTicketUsage(
        { budgetUsedTokens: 10, costTokens: 10, budgetUsedUsd: 0.5 },
        5,
        0.25
      )
    ).toEqual({
      budgetUsedTokens: 15,
      costTokens: 15,
      budgetUsedUsd: 0.75,
    });
  });

  it('无成本事实（缺失 / 0 / NaN / Infinity）⇒ 不写 budgetUsedUsd', () => {
    for (const costUsd of [undefined, 0, -1, NaN, Infinity]) {
      const patch = accumulateTicketUsage({}, 5, costUsd);
      expect(patch).toEqual({ budgetUsedTokens: 5, costTokens: 5 });
      expect(patch && 'budgetUsedUsd' in patch).toBe(false);
    }
  });

  it('只有成本没有 tokens ⇒ 只写 budgetUsedUsd', () => {
    expect(accumulateTicketUsage({ budgetUsedUsd: 0.5 }, 0, 0.25)).toEqual({
      budgetUsedUsd: 0.75,
    });
  });

  it('两者都无事实 ⇒ undefined（不写字段）', () => {
    expect(accumulateTicketUsage({}, 0)).toBeUndefined();
    expect(accumulateTicketUsage({}, NaN, 0)).toBeUndefined();
  });

  it('已有字段损坏（字符串 / NaN）⇒ 按 0 起算', () => {
    expect(
      accumulateTicketUsage(
        { budgetUsedTokens: 'oops', costTokens: NaN, budgetUsedUsd: null },
        7,
        0.5
      )
    ).toEqual({ budgetUsedTokens: 7, costTokens: 7, budgetUsedUsd: 0.5 });
  });
});
