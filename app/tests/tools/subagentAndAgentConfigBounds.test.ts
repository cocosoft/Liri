/**
 * SubAgentEngine / AgentTool / AgentRunLedger 非法数值配置归一回归
 * （issue #2377 / #2375）。
 */
import { describe, expect, it } from 'bun:test';
import { SubAgentEngine } from '@openliri/tool-agent/AgentTool/SubAgentEngine';
import { AgentTool } from '@openliri/tool-agent/AgentTool/AgentTool';
import { AgentRunLedger } from '@openliri/tool-agent/AgentTool/AgentRunLedger';
import { DEFAULT_SUBAGENT_MAX_TURNS } from '@openliri/infra/constants';

describe('SubAgentEngine 非法数值配置（issue #2377）', () => {
  it('NaN/0/负数/Infinity 回退默认值，合法值保留', () => {
    const engine = new SubAgentEngine({
      defaultMaxTurns: Number.NaN,
      timeoutMs: 0,
    });
    const cfg = (engine as unknown as { config: Record<string, number> })
      .config;
    expect(cfg.defaultMaxTurns).toBe(DEFAULT_SUBAGENT_MAX_TURNS);
    expect(cfg.timeoutMs).toBe(600000);

    const engine2 = new SubAgentEngine({
      defaultMaxTurns: 5,
      timeoutMs: 3000,
    });
    const cfg2 = (engine2 as unknown as { config: Record<string, number> })
      .config;
    expect(cfg2.defaultMaxTurns).toBe(5);
    expect(cfg2.timeoutMs).toBe(3000);

    const engine3 = new SubAgentEngine({
      defaultMaxTurns: Infinity,
      timeoutMs: -5,
    });
    const cfg3 = (engine3 as unknown as { config: Record<string, number> })
      .config;
    expect(cfg3.defaultMaxTurns).toBe(DEFAULT_SUBAGENT_MAX_TURNS);
    expect(cfg3.timeoutMs).toBe(600000);
  });
});

describe('AgentTool / AgentRunLedger 并发上限（issue #2375）', () => {
  it('maxConcurrentAgents 非法值回退默认上限；合法值取整保留', () => {
    const defaultLimit = (
      new AgentTool() as unknown as { config: { maxConcurrentAgents: number } }
    ).config.maxConcurrentAgents;
    for (const bad of [Number.NaN, Infinity, 0, -1]) {
      const tool = new AgentTool({ maxConcurrentAgents: bad });
      const cfg = (
        tool as unknown as { config: { maxConcurrentAgents: number } }
      ).config;
      expect(cfg.maxConcurrentAgents).toBe(defaultLimit);
      expect(Number.isFinite(cfg.maxConcurrentAgents)).toBe(true);
    }
    const custom = new AgentTool({ maxConcurrentAgents: 2.9 });
    expect(
      (custom as unknown as { config: { maxConcurrentAgents: number } }).config
        .maxConcurrentAgents
    ).toBe(2);
  });

  it('tryReserve 对非法 limit fail-closed', () => {
    const ledger = new AgentRunLedger();
    for (const badLimit of [Number.NaN, Infinity, 0, -1]) {
      expect(
        ledger.tryReserve({
          id: `id-${String(badLimit)}`,
          name: 'n',
          type: 'general',
          weight: 1,
          limit: badLimit,
        })
      ).toBeNull();
    }
    expect(
      ledger.tryReserve({
        id: 'ok',
        name: 'ok',
        type: 'general',
        weight: 1,
        limit: 1,
      })
    ).not.toBeNull();
  });
});
