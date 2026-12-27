import { describe, expect, it } from 'bun:test';

import { CommandRegistry } from '../../src/commands/registry/CommandRegistry';
import type { Command } from '../../src/commands/types/index';

function makeCommand(
  name: string,
  aliases: string[] = [],
  extra: Partial<Command> = {}
): Command {
  return {
    type: 'action',
    name,
    description: '',
    loadedFrom: 'builtin',
    aliases,
    ...extra,
  };
}

describe('CommandRegistry.searchCommands 边界与别名评分', () => {
  it('显式 limit 0/负数/NaN 返回空数组，正数与省略保持语义', () => {
    const registry = new CommandRegistry();
    registry.register(makeCommand('alpha'));
    registry.register(makeCommand('beta'));

    expect(registry.searchCommands('', { limit: 0 })).toEqual([]);
    expect(registry.searchCommands('', { limit: -1 })).toEqual([]);
    expect(registry.searchCommands('', { limit: Number.NaN })).toEqual([]);
    expect(registry.searchCommands('', { limit: 1 })).toHaveLength(1);
    expect(registry.searchCommands('')).toHaveLength(2);
  });

  it('别名精确匹配优先于首个部分匹配别名', () => {
    const registry = new CommandRegistry();
    registry.register(makeCommand('alpha', ['alpha-foobar', 'foo']));
    registry.register(makeCommand('beta', ['beta-foobar']));

    const results = registry.searchCommands('foo');
    expect(results[0]?.command.name).toBe('alpha');
    expect(results[0]?.relevance).toBe(15);
    expect(results[1]?.command.name).toBe('beta');
    expect(results[1]?.relevance).toBe(8);
  });

  it('默认过滤隐藏命令，includeHidden 时返回', () => {
    const registry = new CommandRegistry();
    registry.register(
      makeCommand('hidden_cmd', [], { isHidden: true } as Partial<Command>)
    );

    expect(registry.searchCommands('hidden')).toEqual([]);
    expect(
      registry
        .searchCommands('hidden', { includeHidden: true })
        .map((r) => r.command.name)
    ).toEqual(['hidden_cmd']);
  });
});
