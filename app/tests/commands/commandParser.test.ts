import { describe, expect, it } from 'bun:test';

import { CommandParser } from '../../src/commands/parser/CommandParser';
import { commandRegistry } from '@modules/commands';
import type { Command } from '../../src/commands/types/index';

let sequence = 0;

function uniqueName(prefix: string): string {
  sequence += 1;
  return `__cmdparser_test_${prefix}_${Date.now()}_${sequence}`;
}

function registerTestCommand(
  name: string,
  onExecute: (args: string, options: unknown) => void
): void {
  const command: Command = {
    type: 'action',
    name,
    description: 'command parser test',
    loadedFrom: 'builtin',
    load: async () => ({
      execute: async (args: string, context) => {
        onExecute(args, context.options);
        return { success: true, data: { args } };
      },
    }),
  };
  expect(commandRegistry.register(command)).toBe(true);
}

describe('CommandParser 参数收集与执行', () => {
  it('顶层命令位置参数与选项正确传入 execute', async () => {
    const name = uniqueName('args');
    let receivedArgs = '';
    let receivedOptions: Record<string, unknown> = {};
    registerTestCommand(name, (args, options) => {
      receivedArgs = args;
      receivedOptions = (options ?? {}) as Record<string, unknown>;
    });

    try {
      const parser = new CommandParser();
      parser.registerCommand({
        name,
        description: 'args test',
        options: [{ flags: '--flag', description: 'flag option' }],
      });

      await parser
        .getProgram()
        .parseAsync(['node', 'script', name, 'a', 'b', '--flag']);

      expect(receivedArgs).toBe('a b');
      expect(receivedOptions.flag).toBe(true);
    } finally {
      commandRegistry.removeCommand(name);
    }
  });

  it('顶层命令无位置参数时不再抛 args.join 错误', async () => {
    const name = uniqueName('noargs');
    let receivedArgs = 'unset';
    registerTestCommand(name, (args) => {
      receivedArgs = args;
    });

    try {
      const parser = new CommandParser();
      parser.registerCommand({ name, description: 'noargs test' });

      await parser.getProgram().parseAsync(['node', 'script', name]);

      expect(receivedArgs).toBe('');
    } finally {
      commandRegistry.removeCommand(name);
    }
  });

  it('子命令位置参数正确解析并执行完整命令名', async () => {
    const parent = uniqueName('parent');
    const fullName = `${parent} sub`;
    let receivedArgs = '';
    registerTestCommand(fullName, (args) => {
      receivedArgs = args;
    });

    try {
      const parser = new CommandParser();
      parser.registerCommand({
        name: parent,
        description: 'parent test',
        subcommands: [{ name: 'sub', description: 'sub test' }],
      });

      await parser
        .getProgram()
        .parseAsync(['node', 'script', parent, 'sub', 'x']);

      expect(receivedArgs).toBe('x');
    } finally {
      commandRegistry.removeCommand(fullName);
    }
  });
});
