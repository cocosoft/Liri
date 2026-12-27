import { describe, expect, it } from 'bun:test';

import { CommandCatalog } from '../../src/commands/framework/CommandCatalog';
import type { Command } from '../../src/commands/types/index';

function makeCommand(
  name: string,
  aliases: string[] = [],
  type: Command['type'] = 'action'
): Command {
  return {
    type,
    name,
    description: '',
    loadedFrom: 'builtin',
    aliases,
  };
}

describe('CommandCatalog 命令计数', () => {
  it('命令总数不把别名计入，且别名查询不受影响', () => {
    const catalog = new CommandCatalog();
    catalog.syncCommands([
      makeCommand('terminalSetup', ['terminal', 'term']),
      makeCommand('brief', [], 'prompt'),
    ]);

    expect(catalog.getCommandCount()).toBe(2);
    expect(
      catalog
        .searchCommands({ query: 'term', exact: true })
        .map((cmd) => cmd.name)
    ).toEqual(['terminalSetup']);
  });

  it('空目录为 0，重复同步按新命令集计数', () => {
    const catalog = new CommandCatalog();
    expect(catalog.getCommandCount()).toBe(0);

    catalog.syncCommands([makeCommand('one', ['uno', 'eins'])]);
    expect(catalog.getCommandCount()).toBe(1);

    catalog.syncCommands([makeCommand('two')]);
    expect(catalog.getCommandCount()).toBe(1);
    expect(catalog.searchCommands({ query: 'uno', exact: true })).toEqual([]);
  });
});
