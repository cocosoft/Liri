/**
 * Agent 使用率聚合守卫（2026-12-03，Agent 治理 P3-1）
 */
import { describe, expect, it } from 'bun:test';
import { aggregateAgentUsage } from '@openliri/service/runtime/api/agentUsage';

describe('aggregateAgentUsage', () => {
  it('按 agentType 计数，并记录最近一次 startedAt/status', () => {
    const stats = aggregateAgentUsage([
      { agentType: 'general', status: 'completed', startedAt: 100 },
      { agentType: 'general', status: 'failed', startedAt: 300 },
      { agentType: 'general', status: 'completed', startedAt: 200 },
      { agentType: 'architect', status: 'completed', startedAt: 500 },
    ]);

    expect(stats.get('general')).toEqual({
      runs: 3,
      lastStartedAt: 300,
      lastStatus: 'failed',
    });
    expect(stats.get('architect')).toEqual({
      runs: 1,
      lastStartedAt: 500,
      lastStatus: 'completed',
    });
  });

  it('非数字 startedAt 不参与最近一次比较（计数仍累加）', () => {
    const stats = aggregateAgentUsage([
      { agentType: 'explore', status: 'completed', startedAt: 'bad' },
      { agentType: 'explore', status: 'failed', startedAt: 10 },
    ]);
    expect(stats.get('explore')).toEqual({
      runs: 2,
      lastStartedAt: 10,
      lastStatus: 'failed',
    });
  });
});
