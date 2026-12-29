/**
 * #1915：CommandCatalog.recordInvocation duration 数值健壮性。
 */
import { describe, expect, it } from 'bun:test';
import { CommandCatalog } from '../../src/commands/framework/CommandCatalog';
import type { Command } from '../../src/commands/types/index';

function sync(catalog: CommandCatalog, names: string[]): void {
  catalog.syncCommands(
    names.map((name) => ({
      type: 'action',
      name,
      description: name,
      loadedFrom: 'builtin',
    })) as Command[]
  );
}

describe('#1915 CommandCatalog duration 校验', () => {
  it('首次 NaN/负数/Infinity ⇒ avgDuration 0', () => {
    const catalog = new CommandCatalog();
    sync(catalog, ['nan', 'neg', 'inf']);
    catalog.recordInvocation('nan', Number.NaN);
    catalog.recordInvocation('neg', -5);
    catalog.recordInvocation('inf', Number.POSITIVE_INFINITY);
    const byName = new Map(catalog.getUsageStats().map((s) => [s.name, s]));
    expect(byName.get('nan')?.avgDuration).toBe(0);
    expect(byName.get('neg')?.avgDuration).toBe(0);
    expect(byName.get('inf')?.avgDuration).toBe(0);
  });

  it('先合法后非法 / 先非法后合法，平均值有限且正确加权', () => {
    const catalog = new CommandCatalog();
    sync(catalog, ['a', 'b']);
    catalog.recordInvocation('a', 10);
    catalog.recordInvocation('a', Number.NaN); // 按 0
    catalog.recordInvocation('a', 20); // (10+0+20)/3 = 10
    expect(catalog.getUsageStats()[0]?.avgDuration).toBe(10);

    catalog.recordInvocation('b', -3); // 按 0
    catalog.recordInvocation('b', 8); // (0+8)/2=4
    const byName = new Map(catalog.getUsageStats().map((s) => [s.name, s]));
    expect(byName.get('b')?.avgDuration).toBe(4);
    expect(byName.get('b')?.invokeCount).toBe(2);
  });
});
