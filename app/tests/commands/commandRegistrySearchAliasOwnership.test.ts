import { describe, expect, it } from 'bun:test';

import { CommandRegistry } from '../../src/commands/registry/CommandRegistry';
import type { Command } from '../../src/commands/types/index';

function makeCommand(name: string, aliases: string[] = []): Command {
  return {
    type: 'action',
    name,
    description: '',
    loadedFrom: 'builtin',
    aliases,
  } as Command;
}

describe('CommandRegistry.searchCommands 别名生效归属', () => {
  it('被冲突拒绝的声明别名不参与搜索匹配', () => {
    const registry = new CommandRegistry();
    const alpha = makeCommand('alpha', ['foo']);
    const beta = makeCommand('beta', ['foo']);

    expect(registry.register(alpha)).toBe(true);
    expect(registry.register(beta)).toBe(true);

    const results = registry.searchCommands('foo', {
      searchFields: ['aliases'],
    });
    expect(results.map((r) => r.command.name)).toEqual(['alpha']);
  });

  it('生效别名的精确/部分匹配与大小写不敏感保持正常', () => {
    const registry = new CommandRegistry();
    expect(registry.register(makeCommand('gamma', ['foobar', 'mixed']))).toBe(
      true
    );

    expect(
      registry
        .searchCommands('foo', { searchFields: ['aliases'] })
        .map((r) => r.command.name)
    ).toEqual(['gamma']);
    expect(
      registry
        .searchCommands('MIXED', { searchFields: ['aliases'] })
        .map((r) => r.command.name)
    ).toEqual(['gamma']);
  });

  it('无匹配查询返回空数组', () => {
    const registry = new CommandRegistry();
    registry.register(makeCommand('gamma', ['foobar']));
    expect(
      registry.searchCommands('zzz', { searchFields: ['aliases'] })
    ).toEqual([]);
  });
});
