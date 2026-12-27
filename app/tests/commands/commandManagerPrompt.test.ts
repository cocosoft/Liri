import { describe, expect, it } from 'bun:test';

import { CommandManager } from '../../src/commands/manager/CommandManager';
import { CommandRegistry } from '../../src/commands/registry/CommandRegistry';
import { commandLoaderRegistry } from '@modules/commands';
import type { Command } from '../../src/commands/types/index';

function setup(): { registry: CommandRegistry; manager: CommandManager } {
  const registry = new CommandRegistry();
  return {
    registry,
    manager: new CommandManager(registry, commandLoaderRegistry),
  };
}

function promptOf(result: { data?: unknown }): unknown {
  return (result.data as { prompt?: unknown } | undefined)?.prompt;
}

describe('CommandManager prompt 命令执行', () => {
  it('执行带内联 getPromptForCommand 的命令（同步字符串返回）', async () => {
    const { registry, manager } = setup();
    const command: Command = {
      type: 'prompt',
      name: 'plan',
      description: 'plan test',
      loadedFrom: 'builtin',
      getPromptForCommand(args: string): string {
        return `plan:${args}`;
      },
    };
    registry.register(command);

    const result = await manager.executeCommand('plan', 'abc', {});

    expect(result.success).toBe(true);
    expect(promptOf(result)).toBe('plan:abc');
  });

  it('执行带内联 async getPromptForCommand 的命令（内容块数组返回）', async () => {
    const { registry, manager } = setup();
    const command: Command = {
      type: 'prompt',
      name: 'blocks',
      description: 'blocks test',
      loadedFrom: 'builtin',
      async getPromptForCommand(args: string) {
        return [{ type: 'text', text: `blocks:${args}` }];
      },
    };
    registry.register(command);

    const result = await manager.executeCommand('blocks', 'xyz', {});

    expect(result.success).toBe(true);
    expect(promptOf(result)).toEqual([{ type: 'text', text: 'blocks:xyz' }]);
  });

  it('load() 返回的 async getPromptForCommand 被正确 await', async () => {
    const { registry, manager } = setup();
    const command: Command = {
      type: 'prompt',
      name: 'review',
      description: 'review test',
      loadedFrom: 'builtin',
      load: async () => ({
        async getPromptForCommand(args: string) {
          return [{ type: 'text', text: `review:${args}` }];
        },
      }),
    };
    registry.register(command);

    const result = await manager.executeCommand('review', 'diff', {});

    expect(result.success).toBe(true);
    expect(promptOf(result)).toEqual([{ type: 'text', text: 'review:diff' }]);
  });

  it('async getPromptForCommand 抛错时返回失败结果', async () => {
    const { registry, manager } = setup();
    const command: Command = {
      type: 'prompt',
      name: 'boom',
      description: 'boom test',
      loadedFrom: 'builtin',
      load: async () => ({
        async getPromptForCommand() {
          throw new Error('prompt failed');
        },
      }),
    };
    registry.register(command);

    const result = await manager.executeCommand('boom', '', {});

    expect(result.success).toBe(false);
    expect(result.error).toContain('prompt failed');
  });

  it('无任何实现的命令仍返回 has no implementation', async () => {
    const { registry, manager } = setup();
    const command: Command = {
      type: 'action',
      name: 'empty',
      description: 'empty test',
      loadedFrom: 'builtin',
    };
    registry.register(command);

    const result = await manager.executeCommand('empty', '', {});

    expect(result.success).toBe(false);
    expect(result.error).toContain('has no implementation');
  });
});
