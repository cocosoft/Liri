import { describe, expect, it } from 'bun:test';

import { CommandCatalog } from '../../src/commands/framework/CommandCatalog';

function sync(catalog: CommandCatalog, names: string[]): void {
  catalog.syncCommands(
    names.map((name) => ({
      type: 'action',
      name,
      description: name,
      loadedFrom: 'builtin',
    })) as never[]
  );
}

describe('CommandCatalog limit 边界', () => {
  it('getMostUsedCommands 对 0/负数/NaN limit 返回空数组', () => {
    const catalog = new CommandCatalog();
    sync(catalog, ['a', 'b']);
    catalog.recordInvocation('a', 10);
    catalog.recordInvocation('b', 20);
    catalog.recordInvocation('b', 5);

    expect(catalog.getMostUsedCommands(0)).toEqual([]);
    expect(catalog.getMostUsedCommands(-1)).toEqual([]);
    expect(catalog.getMostUsedCommands(Number.NaN)).toEqual([]);
    expect(catalog.getMostUsedCommands(1).map((s) => s.name)).toEqual(['b']);
  });

  it('getRecentCommands 对 0/负数/NaN limit 返回空数组', () => {
    const catalog = new CommandCatalog();
    sync(catalog, ['a', 'b']);
    catalog.recordInvocation('a', 10);
    catalog.recordInvocation('b', 20);

    expect(catalog.getRecentCommands(0)).toEqual([]);
    expect(catalog.getRecentCommands(-1)).toEqual([]);
    expect(catalog.getRecentCommands(Number.NaN)).toEqual([]);
  });

  it('getRecentCommands 正数 limit 仍按最近使用时间降序', async () => {
    const catalog = new CommandCatalog();
    sync(catalog, ['old', 'new']);
    catalog.recordInvocation('old', 1);
    await new Promise((resolve) => setTimeout(resolve, 2));
    catalog.recordInvocation('new', 1);

    expect(catalog.getRecentCommands(1).map((s) => s.name)).toEqual(['new']);
  });
});
