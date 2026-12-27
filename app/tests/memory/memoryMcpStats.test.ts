/**
 * GitHub #384：MCP memory_stats 格式化 helper（stats + 可选 observability）。
 */
import { describe, expect, it } from 'bun:test';
import { formatMemoryStatsText } from '../../src/entrypoints/mcp-memory';

describe('MCP memory_stats 格式化（#384）', () => {
  it('无 observability 时只输出 stats', () => {
    const parsed = JSON.parse(
      formatMemoryStatsText({
        total: 2,
        byType: { decision: 2 },
        recent: 1,
        totalSize: 128,
      })
    );
    expect(parsed.success).toBe(true);
    expect(parsed.stats.total).toBe(2);
    expect(parsed.stats.byType.decision).toBe(2);
    expect(parsed.stats.recent).toBe(1);
    expect(parsed.stats.totalSize).toBe(128);
    expect(parsed.stats.observability).toBeUndefined();
  });

  it('带 observability 时包含 reads/writes/searches/access', () => {
    const observability = {
      reads: { total: 1, hits: 1, misses: 0 },
      writes: {
        attempted: 2,
        succeeded: 1,
        rejectedSecrets: 1,
        rejectedDuplicates: 0,
      },
      searches: { total: 1, withResults: 1, empty: 0 },
      access: { recorded: 1 },
    };
    const parsed = JSON.parse(
      formatMemoryStatsText(
        { total: 1, byType: { user_fact: 1 }, recent: 1, totalSize: 20 },
        observability
      )
    );
    expect(parsed.stats.observability).toEqual(observability);
  });
});
