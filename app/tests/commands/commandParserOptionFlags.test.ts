/**
 * #1909：CommandOption 契约缺省 flags 推导（避免 Commander new Option(undefined) 裸 TypeError）。
 */
import { describe, expect, it } from 'bun:test';

import { CommandParser } from '../../src/commands/parser/CommandParser';
import { commandRegistry } from '@modules/commands';
import type { Command } from '../../src/commands/types/index';

let sequence = 0;
function uniqueName(prefix: string): string {
  sequence += 1;
  return `__cmdparser_flags_${prefix}_${Date.now()}_${sequence}`;
}

function registerTestCommand(
  name: string,
  onExecute: (args: string, options: unknown) => void
): void {
  const command: Command = {
    type: 'action',
    name,
    description: 'command parser flags test',
    loadedFrom: 'builtin',
    load: async () => ({
      execute: async (args, context) => {
        onExecute(args, context.options);
        return { success: true, data: { args } };
      },
    }),
  };
  expect(commandRegistry.register(command)).toBe(true);
}

describe('#1909 CommandParser flags 推导', () => {
  it('仅声明 name/type/defaultValue 时不抛错，默认值与显式值可用', async () => {
    const name = uniqueName('name');
    let received: Record<string, unknown> = {};
    registerTestCommand(name, (_args, options) => {
      received = options as Record<string, unknown>;
    });
    try {
      const parser = new CommandParser();
      expect(() =>
        parser.registerCommand({
          name,
          description: 'demo',
          options: [
            {
              name: 'mode',
              type: 'string',
              description: 'mode',
              defaultValue: 'fast',
            },
          ],
        })
      ).not.toThrow();

      await parser.getProgram().parseAsync(['node', 'script', name]);
      expect(received.mode).toBe('fast');
      await parser
        .getProgram()
        .parseAsync(['node', 'script', name, '--mode', 'slow']);
      expect(received.mode).toBe('slow');
    } finally {
      commandRegistry.removeCommand(name);
    }
  });

  it('shortName + name 同时支持 -m / --mode', async () => {
    const name = uniqueName('short');
    let received: Record<string, unknown> = {};
    registerTestCommand(name, (_args, options) => {
      received = options as Record<string, unknown>;
    });
    try {
      const parser = new CommandParser();
      parser.registerCommand({
        name,
        description: 'short demo',
        options: [
          {
            name: 'mode',
            shortName: 'm',
            type: 'string',
            description: 'mode',
          },
        ],
      });
      await parser
        .getProgram()
        .parseAsync(['node', 'script', name, '-m', 'alpha']);
      expect(received.mode).toBe('alpha');
      await parser
        .getProgram()
        .parseAsync(['node', 'script', name, '--mode', 'beta']);
      expect(received.mode).toBe('beta');
    } finally {
      commandRegistry.removeCommand(name);
    }
  });

  it('boolean 类型生成开关（不带 value）', async () => {
    const name = uniqueName('booltype');
    let received: Record<string, unknown> = {};
    registerTestCommand(name, (_args, options) => {
      received = options as Record<string, unknown>;
    });
    try {
      const parser = new CommandParser();
      parser.registerCommand({
        name,
        description: 'bool demo',
        options: [{ name: 'verbose', type: 'boolean', description: 'verbose' }],
      });
      await parser
        .getProgram()
        .parseAsync(['node', 'script', name, '--verbose']);
      expect(received.verbose).toBe(true);
    } finally {
      commandRegistry.removeCommand(name);
    }
  });

  it('缺少 flags 且无有效 name 的选项被跳过而非抛裸 TypeError', () => {
    const parser = new CommandParser();
    expect(() =>
      parser.registerCommand({
        name: uniqueName('skip'),
        description: 'skip invalid option',
        options: [{ description: 'no name', type: 'string' }],
      })
    ).not.toThrow();
  });
});
