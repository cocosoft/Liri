import { describe, expect, it } from 'bun:test';

import { CommandCatalog } from '../../src/commands/framework/CommandCatalog';
import type { Command } from '../../src/commands/types/index';

function makeCommand(name: string, aliases: string[] = []): Command {
  return {
    type: 'action',
    name,
    description: '',
    loadedFrom: 'builtin',
    aliases,
  };
}

describe('CommandCatalog.syncCommands 别名优先级', () => {
  it('真实命令名不会被其他命令别名覆盖，结果与顺序无关', () => {
    const target = makeCommand('target');
    const holder = makeCommand('holder', ['target', 'hold']);

    for (const commands of [
      [target, holder],
      [holder, target],
    ]) {
      const catalog = new CommandCatalog();
      catalog.syncCommands(commands);

      expect(
        catalog
          .searchCommands({ query: 'target', exact: true })
          .map((cmd) => cmd.name)
      ).toEqual(['target']);
      expect(catalog.getCommandCount()).toBe(2);
      expect(
        catalog
          .searchCommands({ query: 'hold', exact: true })
          .map((cmd) => cmd.name)
      ).toEqual(['holder']);
    }
  });

  it('别名冲突先到先得，重复同步行为一致', () => {
    const catalog = new CommandCatalog();
    const a = makeCommand('a', ['shared']);
    const b = makeCommand('b', ['shared']);

    catalog.syncCommands([a, b]);
    expect(
      catalog
        .searchCommands({ query: 'shared', exact: true })
        .map((cmd) => cmd.name)
    ).toEqual(['a']);
    expect(catalog.getCommandCount()).toBe(2);

    catalog.syncCommands([a, b]);
    expect(
      catalog
        .searchCommands({ query: 'shared', exact: true })
        .map((cmd) => cmd.name)
    ).toEqual(['a']);
    expect(catalog.getCommandCount()).toBe(2);
  });
});
