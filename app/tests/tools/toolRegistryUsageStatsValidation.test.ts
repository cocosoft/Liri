/**
 * #1916：ToolRegistry.updateUsageStats executionTime 数值健壮性。
 */
import { describe, expect, it } from 'bun:test';
import { ToolRegistry } from '@modules/tool/ToolRegistry';

function register(registry: ToolRegistry, name: string): void {
  registry.registerTool({ name, aliases: [] } as never);
}

describe('#1916 ToolRegistry executionTime 校验', () => {
  it('首次 NaN/负数/Infinity ⇒ averageExecutionTime 0', () => {
    const registry = new ToolRegistry();
    register(registry, 'nan');
    register(registry, 'neg');
    register(registry, 'inf');
    registry.updateUsageStats('nan', true, Number.NaN);
    registry.updateUsageStats('neg', false, -5);
    registry.updateUsageStats('inf', true, Number.POSITIVE_INFINITY);
    expect(registry.getToolUsageStats('nan')?.averageExecutionTime).toBe(0);
    expect(registry.getToolUsageStats('neg')?.averageExecutionTime).toBe(0);
    expect(registry.getToolUsageStats('neg')?.failureCount).toBe(1);
    expect(registry.getToolUsageStats('inf')?.averageExecutionTime).toBe(0);
  });

  it('先合法后非法 / 先非法后合法，平均值有限且正确加权', () => {
    const registry = new ToolRegistry();
    register(registry, 'a');
    registry.updateUsageStats('a', true, 10);
    registry.updateUsageStats('a', true, Number.NaN);
    registry.updateUsageStats('a', true, 20);
    expect(registry.getToolUsageStats('a')?.averageExecutionTime).toBe(10);
    expect(registry.getToolUsageStats('a')?.usageCount).toBe(3);
  });
});
