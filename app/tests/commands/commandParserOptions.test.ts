import { describe, expect, it } from 'bun:test';

import { CommandParser } from '../../src/commands/parser/CommandParser';
import { commandRegistry } from '@modules/commands';
import type { Command } from '../../src/commands/types/index';

let sequence = 0;

function uniqueName(prefix: string): string {
  sequence += 1;
  return `__cmdparser_options_${prefix}_${Date.now()}_${sequence}`;
}

function registerTestCommand(
  name: string,
  onExecute: (args: string, options: unknown) => void
): void {
  const command: Command = {
    type: 'action',
    name,
    description: 'command parser options test',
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

describe('CommandParser 选项默认值与必填配置', () => {
  it('选项 defaultValue 未在命令行提供时注入 options', async () => {
    const name = uniqueName('default');
    let receivedOptions: Record<string, unknown> = {};
    registerTestCommand(name, (_args, options) => {
      receivedOptions = (options ?? {}) as Record<string, unknown>;
    });

    try {
      const parser = new CommandParser();
      parser.registerCommand({
        name,
        description: 'default test',
        options: [
          {
            flags: '--mode <mode>',
            description: 'mode option',
            defaultValue: 'fast',
          },
        ],
      });

      await parser.getProgram().parseAsync(['node', 'script', name]);
      expect(receivedOptions.mode).toBe('fast');
    } finally {
      commandRegistry.removeCommand(name);
    }
  });

  it('required 选项缺失时解析失败，提供时正常传入', async () => {
    const name = uniqueName('required');
    let receivedOptions: Record<string, unknown> = {};
    registerTestCommand(name, (_args, options) => {
      receivedOptions = (options ?? {}) as Record<string, unknown>;
    });

    try {
      const parser = new CommandParser();
      const program = parser.getProgram();
      program.exitOverride();
      parser.registerCommand({
        name,
        description: 'required test',
        options: [
          {
            flags: '--name <name>',
            description: 'required name',
            required: true,
          },
        ],
      });

      await expect(
        program.parseAsync(['node', 'script', name])
      ).rejects.toThrow();

      await parser
        .getProgram()
        .parseAsync(['node', 'script', name, '--name', 'abc']);
      expect(receivedOptions.name).toBe('abc');
    } finally {
      commandRegistry.removeCommand(name);
    }
  });

  it('子命令选项默认值生效', async () => {
    const parent = uniqueName('parent');
    const fullName = `${parent} sub`;
    let receivedOptions: Record<string, unknown> = {};
    registerTestCommand(fullName, (_args, options) => {
      receivedOptions = (options ?? {}) as Record<string, unknown>;
    });

    try {
      const parser = new CommandParser();
      parser.registerCommand({
        name: parent,
        description: 'parent with sub options',
        subcommands: [
          {
            name: 'sub',
            description: 'sub test',
            options: [
              {
                flags: '--level <level>',
                description: 'level option',
                defaultValue: 'high',
              },
            ],
          },
        ],
      });

      await parser.getProgram().parseAsync(['node', 'script', parent, 'sub']);
      expect(receivedOptions.level).toBe('high');
    } finally {
      commandRegistry.removeCommand(fullName);
    }
  });

  it('布尔开关选项保持原行为', async () => {
    const name = uniqueName('bool');
    let receivedOptions: Record<string, unknown> = {};
    registerTestCommand(name, (_args, options) => {
      receivedOptions = (options ?? {}) as Record<string, unknown>;
    });

    try {
      const parser = new CommandParser();
      parser.registerCommand({
        name,
        description: 'bool flag test',
        options: [{ flags: '--flag', description: 'boolean flag' }],
      });

      await parser.getProgram().parseAsync(['node', 'script', name, '--flag']);
      expect(receivedOptions.flag).toBe(true);
    } finally {
      commandRegistry.removeCommand(name);
    }
  });
});
