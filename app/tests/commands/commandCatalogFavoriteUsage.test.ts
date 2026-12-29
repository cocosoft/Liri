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

describe('CommandCatalog 收藏与使用统计分离', () => {
  it('仅收藏未使用命令不出现在最常用/最近使用，但保留在收藏', () => {
    const catalog = new CommandCatalog();
    sync(catalog, ['run', 'starred']);
    catalog.recordInvocation('run', 10);
    catalog.toggleFavorite('starred');

    expect(catalog.getFavorites().map((s) => s.name)).toEqual(['starred']);
    expect(catalog.getMostUsedCommands().map((s) => s.name)).toEqual(['run']);
    expect(catalog.getRecentCommands().map((s) => s.name)).toEqual(['run']);
  });

  it('已调用并收藏的命令仍进入最常用/最近使用且 favorite=true', () => {
    const catalog = new CommandCatalog();
    sync(catalog, ['used']);
    catalog.recordInvocation('used', 10);
    catalog.toggleFavorite('used');

    const recent = catalog.getRecentCommands();
    expect(recent.map((s) => s.name)).toEqual(['used']);
    expect(recent[0]?.favorite).toBe(true);

    const mostUsed = catalog.getMostUsedCommands();
    expect(mostUsed.map((s) => s.name)).toEqual(['used']);
    expect(mostUsed[0]?.favorite).toBe(true);
  });

  it('可取消未使用命令的收藏且不产生使用记录', () => {
    const catalog = new CommandCatalog();
    sync(catalog, ['starred']);
    expect(catalog.toggleFavorite('starred')).toBe(true);
    expect(catalog.getFavorites()).toHaveLength(1);

    expect(catalog.toggleFavorite('starred')).toBe(false);
    expect(catalog.getFavorites()).toEqual([]);
    expect(catalog.getRecentCommands()).toEqual([]);
    expect(catalog.getMostUsedCommands()).toEqual([]);
  });

  it('最常用正数 limit 与次数排序保持正确', () => {
    const catalog = new CommandCatalog();
    sync(catalog, ['a', 'b', 'starred']);
    catalog.recordInvocation('a', 10);
    catalog.recordInvocation('b', 20);
    catalog.recordInvocation('b', 5);
    catalog.toggleFavorite('starred');

    expect(catalog.getMostUsedCommands(1).map((s) => s.name)).toEqual(['b']);
  });
});
