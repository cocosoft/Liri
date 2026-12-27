import { describe, expect, it } from 'bun:test';

import { CommandCompletionManager } from '../../src/commands/completion/CommandCompletionManager';
import { CommandRegistry } from '../../src/commands/registry/CommandRegistry';
import type { Command } from '../../src/commands/types/index';

function setup(): CommandCompletionManager {
  const registry = new CommandRegistry();
  const advisor: Command = {
    type: 'action',
    name: 'advisor',
    description: 'advisor',
    loadedFrom: 'builtin',
    aliases: ['adv'],
  };
  registry.register(advisor);
  return new CommandCompletionManager(registry);
}

describe('CommandCompletionManager 参数补全大小写与别名', () => {
  it('大写命令与别名均可触发 advisor 参数补全', () => {
    const completion = setup();
    const values = (input: string) =>
      completion.getCompletions(input).map((item) => item.value);

    expect(values('/ADVISOR ')).toEqual(['code', 'performance', 'security']);
    expect(values('/adv ')).toEqual(['code', 'performance', 'security']);
  });

  it('小写命令与未知命令行为保持不变', () => {
    const completion = setup();
    const values = (input: string) =>
      completion.getCompletions(input).map((item) => item.value);

    expect(values('/advisor ')).toEqual(['code', 'performance', 'security']);
    expect(values('/unknown ')).toEqual([]);
  });
});
