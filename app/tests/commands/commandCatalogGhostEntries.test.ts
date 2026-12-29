/**
 * #1922：CommandCatalog 不允许幽灵/已移除命令进入收藏与统计。
 */
import { describe, expect, it } from 'bun:test';
import { CommandCatalog } from '../../src/commands/framework/CommandCatalog';
import type { Command } from '../../src/commands/types/index';

function cmd(name: string): Command {
  return {
    type: 'action',
    name,
    description: name,
    loadedFrom: 'builtin',
  };
}

describe('#1922 CommandCatalog 幽灵条目', () => {
  it('未同步命令 toggleFavorite/recordInvocation 不产生条目', () => {
    const catalog = new CommandCatalog();
    catalog.syncCommands([cmd('a')]);
    expect(catalog.toggleFavorite('ghost')).toBe(false);
    catalog.recordInvocation('ghost', 10);
    expect(catalog.getFavorites()).toEqual([]);
    expect(catalog.getUsageStats()).toEqual([]);
    expect(catalog.getMostUsedCommands(5)).toEqual([]);
  });

  it('syncCommands 移除命令后清理旧统计/收藏', () => {
    const catalog = new CommandCatalog();
    catalog.syncCommands([cmd('a'), cmd('b')]);
    catalog.recordInvocation('a', 10);
    catalog.toggleFavorite('a');
    catalog.syncCommands([cmd('b')]);
    expect(catalog.getUsageStats().map((s) => s.name)).toEqual([]);
    expect(catalog.getFavorites()).toEqual([]);
    expect(catalog.getMostUsedCommands(5)).toEqual([]);
  });

  it('已同步命令收藏/统计正常', () => {
    const catalog = new CommandCatalog();
    catalog.syncCommands([cmd('a'), cmd('b')]);
    catalog.recordInvocation('a', 10);
    catalog.recordInvocation('b', 20);
    catalog.recordInvocation('b', 10);
    catalog.toggleFavorite('a');
    expect(catalog.getFavorites().map((s) => s.name)).toEqual(['a']);
    expect(catalog.getMostUsedCommands(1).map((s) => s.name)).toEqual(['b']);
    expect(
      catalog.getUsageStats().find((s) => s.name === 'a')?.invokeCount
    ).toBe(1);
  });
});
