/**
 * GitHub #414：可观测健康告警阈值与 stats 输出。
 */
import { describe, expect, it } from 'bun:test';
import {
  buildMemoryObservabilityAlerts,
  type MemoryObservabilitySnapshot,
} from '@openliri/infra/memory/MemoryObservability';
import { formatMemoryStatsText } from '../../src/entrypoints/mcp-memory';

function snapshot(
  overrides: Partial<MemoryObservabilitySnapshot> = {}
): MemoryObservabilitySnapshot {
  return {
    reads: { total: 0, hits: 0, misses: 0 },
    writes: {
      attempted: 0,
      succeeded: 0,
      rejectedSecrets: 0,
      rejectedDuplicates: 0,
    },
    searches: { total: 0, withResults: 0, empty: 0 },
    access: { recorded: 0 },
    ...overrides,
  };
}

describe('可观测健康告警（#414）', () => {
  it('空/小样本无告警；达到阈值生成对应告警', () => {
    expect(buildMemoryObservabilityAlerts(snapshot())).toEqual([]);
    expect(
      buildMemoryObservabilityAlerts(
        snapshot({
          writes: {
            attempted: 4,
            succeeded: 0,
            rejectedSecrets: 0,
            rejectedDuplicates: 4,
          },
          searches: { total: 4, withResults: 0, empty: 4 },
          reads: { total: 4, hits: 0, misses: 4 },
        })
      )
    ).toEqual([]);

    const alerts = buildMemoryObservabilityAlerts(
      snapshot({
        writes: {
          attempted: 5,
          succeeded: 1,
          rejectedSecrets: 1,
          rejectedDuplicates: 3,
        },
        searches: { total: 5, withResults: 1, empty: 4 },
        reads: { total: 5, hits: 2, misses: 3 },
      })
    );
    expect(alerts.map((a) => a.code)).toEqual([
      'SECRET_REJECTIONS',
      'HIGH_DUPLICATE_RATE',
      'HIGH_SEARCH_EMPTY_RATE',
      'HIGH_READ_MISS_RATE',
    ]);
    expect(alerts[0].severity).toBe('critical');
    expect(alerts.slice(1).every((a) => a.severity === 'warning')).toBe(true);
  });

  it('MCP memory_stats 格式化可携带 alerts', () => {
    const alerts = [{ code: 'SECRET_REJECTIONS', severity: 'critical' }];
    const parsed = JSON.parse(
      formatMemoryStatsText(
        { total: 0, byType: {}, recent: 0, totalSize: 0 },
        snapshot(),
        alerts
      )
    );
    expect(parsed.stats.alerts).toEqual(alerts);
  });
});
