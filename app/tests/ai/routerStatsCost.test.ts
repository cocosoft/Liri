// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #872：RouterStatsCollector 必须记录真实成本、baseline 成本与节省金额。
 */
import { describe, expect, it } from 'bun:test';
import {
  calculateTotalCost,
  getModelPricing,
  type CostTracker,
} from '@openliri/infra/cost';
import { RouterStatsCollector } from '../../src/ai/router/RouterStatsCollector.js';
import type { RouterConfig } from '../../src/ai/router/types.js';

function makeConfig(statsEnabled: boolean): RouterConfig {
  return {
    enabled: true,
    defaultTier: 'medium',
    tiers: {
      simple: { model: 'm-simple' },
      medium: { model: 'm-baseline' },
    },
    stats: { enabled: statsEnabled },
  };
}

describe('RouterStatsCollector 成本统计（Issue #872）', () => {
  it('记录 actual/baseline/saved 金额', async () => {
    const fakeTracker = { addCost: () => 0.002 } as unknown as CostTracker;
    const collector = new RouterStatsCollector(fakeTracker, makeConfig(true));
    await collector.recordRouteCost(
      { provider: 'p', model: 'm-cheap', tier: 'simple', reason: 'test' },
      { inputTokens: 1000, outputTokens: 500 }
    );
    const record = collector.getRecords()[0];
    const expectedBaseline = calculateTotalCost(
      getModelPricing('m-baseline'),
      1000,
      500,
      0,
      0,
      0,
      'standard',
      0,
      1
    );
    expect(record.actualCostUSD).toBe(0.002);
    expect(record.baselineCostUSD).toBeCloseTo(expectedBaseline, 10);
    expect(record.savedUSD).toBeCloseTo(
      Math.max(0, expectedBaseline - 0.002),
      10
    );
  });

  it('stats 关闭时不记录', async () => {
    const fakeTracker = { addCost: () => 0.002 } as unknown as CostTracker;
    const collector = new RouterStatsCollector(fakeTracker, makeConfig(false));
    await collector.recordRouteCost(
      { provider: 'p', model: 'm-cheap', tier: 'simple', reason: 'test' },
      { inputTokens: 1000, outputTokens: 500 }
    );
    expect(collector.getRecords()).toEqual([]);
  });
});
