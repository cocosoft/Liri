/**
 * AgentRunLedger 拒绝重复活跃 id 覆盖回归（issue #2376）。
 */
import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import {
  AgentRunLedger,
  resetAgentRunLedger,
} from '@openliri/tool-agent/AgentTool/AgentRunLedger';

describe('AgentRunLedger runId 冲突（issue #2376）', () => {
  beforeEach(() => resetAgentRunLedger());
  afterEach(() => resetAgentRunLedger());

  test('同 id 再次 tryReserve 返回 null 且不覆盖既有活跃 run', () => {
    const ledger = new AgentRunLedger();
    const first = ledger.tryReserve({
      id: 'fixed-run',
      name: 'first',
      type: 'general',
      weight: 1,
      limit: 4,
    });
    expect(first).not.toBeNull();
    const second = ledger.tryReserve({
      id: 'fixed-run',
      name: 'second',
      type: 'general',
      weight: 1,
      limit: 4,
    });
    expect(second).toBeNull();
    expect(ledger.liveCount()).toBe(1);
    expect(ledger.viewActive('fixed-run')?.name).toBe('first');
  });
});
