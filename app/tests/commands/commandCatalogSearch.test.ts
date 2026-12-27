import { describe, expect, it } from 'bun:test';

import { CommandCatalog } from '../../src/commands/framework/CommandCatalog';
import type { Command } from '../../src/commands/types/index';

function setup(): { catalog: CommandCatalog; terminal: Command } {
  const terminal: Command = {
    type: 'action',
    name: 'terminalSetup',
    description: 'setup terminal integration',
    loadedFrom: 'builtin',
    aliases: ['term'],
  };
  const mixedAlias: Command = {
    type: 'prompt',
    name: 'mixedAlias',
    description: 'example command',
    loadedFrom: 'builtin',
    aliases: ['MyAlias'],
  };
  const catalog = new CommandCatalog();
  catalog.syncCommands([terminal, mixedAlias]);
  return { catalog, terminal };
}

describe('CommandCatalog 精确搜索大小写', () => {
  it('camelCase 命令名精确搜索可命中', () => {
    const { catalog, terminal } = setup();

    expect(
      catalog.searchCommands({ query: 'terminalSetup', exact: true })
    ).toEqual([terminal]);
    expect(
      catalog.searchCommands({ query: 'TERMINALSETUP', exact: true })
    ).toEqual([terminal]);
  });

  it('混合大小写别名精确搜索可命中', () => {
    const { catalog } = setup();

    expect(
      catalog.searchCommands({ query: 'myalias', exact: true })
    ).toHaveLength(1);
    expect(
      catalog.searchCommands({ query: 'MYALIAS', exact: true })
    ).toHaveLength(1);
    expect(
      catalog.searchCommands({ query: 'MyAlias', exact: true })
    ).toHaveLength(1);
  });

  it('不存在的精确关键词返回空数组', () => {
    const { catalog } = setup();

    expect(
      catalog.searchCommands({ query: 'not_exists', exact: true })
    ).toEqual([]);
  });

  it('非精确搜索与 type 过滤行为保持不变', () => {
    const { catalog, terminal } = setup();

    expect(catalog.searchCommands({ query: 'setup' })).toEqual([terminal]);
    expect(catalog.searchCommands({ query: '', type: 'prompt' })).toHaveLength(
      1
    );
  });
});
