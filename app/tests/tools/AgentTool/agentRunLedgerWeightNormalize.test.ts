/**
 * AgentRunLedger 权重归一回归（issue #637）：
 * (0,1) 小数权重不得归零绕过并发上限。
 */
import { describe, expect, test } from 'bun:test';
import { AgentRunLedger } from '@openliri/tool-agent/AgentTool/AgentRunLedger';

function reserve(
  ledger: AgentRunLedger,
  id: string,
  weight: number | undefined,
  limit: number
) {
  return ledger.tryReserve({
    id,
    name: id,
    type: 'general',
    weight: weight as number,
    limit,
  });
}

describe('AgentRunLedger 权重归一（issue #637）', () => {
  test('limit:1 已占满时，小数权重 0.5 的 tryReserve 必须被拒绝', () => {
    const ledger = new AgentRunLedger();
    expect(reserve(ledger, 'a-full', 1, 1)).not.toBeNull();
    expect(ledger.liveCount()).toBe(1);

    const second = reserve(ledger, 'b-frac', 0.5, 1);
    expect(second).toBeNull();
    expect(ledger.liveCount()).toBe(1);
  });

  test('register 小数权重 0.5 至少计 1 槽位', () => {
    const ledger = new AgentRunLedger();
    ledger.register({
      id: 'a-reg-frac',
      name: 'a-reg-frac',
      type: 'general',
      weight: 0.5,
    });
    expect(ledger.liveCount()).toBe(1);
  });

  test('正小数向下取整但下限 1；非法权重仍折回 1', () => {
    const ledger = new AgentRunLedger();
    expect(reserve(ledger, 'a-int', 1.9, 10)).not.toBeNull();
    expect(ledger.liveCount()).toBe(1);

    for (const [idx, weight] of [undefined, Number.NaN, 0, -2].entries()) {
      const l = new AgentRunLedger();
      expect(reserve(l, `w-${idx}`, weight, 10)).not.toBeNull();
      expect(l.liveCount()).toBe(1);
    }
  });
});
