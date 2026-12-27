import { describe, expect, it } from 'bun:test';

import { CommandCatalog } from '../../src/commands/framework/CommandCatalog';
import type { Command } from '../../src/commands/types/index';

function makeCommand(
  name: string,
  type: Command['type'],
  description: string,
  aliases: string[] = []
): Command {
  return {
    type,
    name,
    description,
    loadedFrom: 'builtin',
    aliases,
  };
}

function setupTypeAndCategoryCatalog(): CommandCatalog {
  const catalog = new CommandCatalog();
  catalog.syncCommands([
    makeCommand('terminalSetup', 'action', 'setup terminal', ['term']),
    makeCommand('mixedAlias', 'prompt', 'example command', ['MyAlias']),
  ]);
  return catalog;
}

describe('CommandCatalog.searchCommands 过滤组合', () => {
  it('type + query 条件按 AND 组合', () => {
    const catalog = setupTypeAndCategoryCatalog();

    expect(catalog.searchCommands({ query: 'setup', type: 'prompt' })).toEqual(
      []
    );
    expect(
      catalog
        .searchCommands({ query: 'setup', type: 'action' })
        .map((c) => c.name)
    ).toEqual(['terminalSetup']);
    expect(
      catalog
        .searchCommands({ query: 'mixedAlias', type: 'prompt' })
        .map((c) => c.name)
    ).toEqual(['mixedAlias']);
  });

  it('exact + type 类型不匹配返回空数组', () => {
    const catalog = setupTypeAndCategoryCatalog();
    expect(
      catalog.searchCommands({
        query: 'terminalSetup',
        exact: true,
        type: 'prompt',
      })
    ).toEqual([]);
    expect(
      catalog
        .searchCommands({
          query: 'terminalSetup',
          exact: true,
          type: 'action',
        })
        .map((c) => c.name)
    ).toEqual(['terminalSetup']);
  });

  it('category 过滤仅返回该分类及子分类命令，不存在分类返回空', () => {
    const catalog = new CommandCatalog();
    catalog.syncCommands([
      makeCommand('edit', 'action', 'edit file'),
      makeCommand('config', 'action', 'config'),
    ]);

    expect(
      catalog.searchCommands({ category: '文件操作' }).map((c) => c.name)
    ).toEqual(['edit']);
    expect(catalog.searchCommands({ category: '不存在分类' })).toEqual([]);
    expect(
      catalog
        .searchCommands({ category: '基础操作', query: 'config' })
        .map((c) => c.name)
    ).toEqual(['config']);
    expect(
      catalog.searchCommands({ category: '文件操作', type: 'prompt' })
    ).toEqual([]);
  });
});
