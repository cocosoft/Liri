/**
 * #1921：CommandRegistry 自别名/重复别名登记守卫。
 */
import { describe, expect, it } from 'bun:test';
import { CommandRegistry } from '../../src/commands/registry/CommandRegistry';
import type { Command } from '../../src/commands/types/index';

describe('#1921 CommandRegistry 别名守卫', () => {
  it('自别名不进入别名统计，也不被别名搜索命中', () => {
    const registry = new CommandRegistry();
    const command: Command = {
      type: 'action',
      name: 'foo',
      description: '',
      loadedFrom: 'builtin',
      aliases: ['foo', 'bar', 'bar'],
    };
    expect(registry.register(command)).toBe(true);
    expect(registry.getCommandStats().aliases).toBe(1);
    expect(
      registry.searchCommands('foo', { searchFields: ['aliases'] })
    ).toEqual([]);
    expect(
      registry
        .searchCommands('bar', { searchFields: ['aliases'] })
        .map((r) => r.command.name)
    ).toEqual(['foo']);
  });

  it('真实别名仍可解析/搜索，重复别名只登记一次', () => {
    const registry = new CommandRegistry();
    registry.register({
      type: 'action',
      name: 'bar',
      description: '',
      loadedFrom: 'builtin',
      aliases: ['b', 'b'],
    });
    expect(registry.getCommand('b')?.name).toBe('bar');
    expect(registry.getCommandStats().aliases).toBe(1);
  });
});
