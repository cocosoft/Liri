/**
 * #1926：嵌套子命令必须使用完整祖先路径（parent child leaf）。
 */
import { describe, expect, it } from 'bun:test';
import { CommandParser } from '../../src/commands/parser/CommandParser';
import { commandRegistry } from '@modules/commands';
import type { Command } from '../../src/commands/types/index';

function unique(prefix: string): string {
  return `__nested_${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

describe('#1926 CommandParser 嵌套子命令路径', () => {
  it('二层嵌套执行完整命令名，不命中缺少祖先的同名陷阱', async () => {
    const parent = unique('parent');
    const child = unique('child');
    const fullName = `${parent} ${child} leaf`;
    const trapName = `${child} leaf`;
    let executedFull = false;
    let executedTrap = false;

    const register = (name: string, onExec: () => void): void => {
      const command: Command = {
        type: 'action',
        name,
        description: 'nested test',
        loadedFrom: 'builtin',
        load: async () => ({
          execute: async () => {
            onExec();
            return { success: true };
          },
        }),
      };
      expect(commandRegistry.register(command)).toBe(true);
    };
    register(fullName, () => (executedFull = true));
    register(trapName, () => (executedTrap = true));

    try {
      const parser = new CommandParser();
      parser.registerCommand({
        name: parent,
        description: 'parent',
        subcommands: [
          {
            name: child,
            description: 'child',
            subcommands: [{ name: 'leaf', description: 'leaf' }],
          },
        ],
      });
      await parser
        .getProgram()
        .parseAsync(['node', 'script', parent, child, 'leaf']);
      expect(executedFull).toBe(true);
      expect(executedTrap).toBe(false);
    } finally {
      commandRegistry.removeCommand(fullName);
      commandRegistry.removeCommand(trapName);
    }
  });

  it('单层子命令仍使用 parent sub', async () => {
    const parent = unique('p1');
    const sub = unique('s1');
    const fullName = `${parent} ${sub}`;
    let executed = false;
    const command: Command = {
      type: 'action',
      name: fullName,
      description: 'single nested',
      loadedFrom: 'builtin',
      load: async () => ({
        execute: async () => {
          executed = true;
          return { success: true };
        },
      }),
    };
    expect(commandRegistry.register(command)).toBe(true);
    try {
      const parser = new CommandParser();
      parser.registerCommand({
        name: parent,
        description: 'parent',
        subcommands: [{ name: sub, description: 'sub' }],
      });
      await parser.getProgram().parseAsync(['node', 'script', parent, sub]);
      expect(executed).toBe(true);
    } finally {
      commandRegistry.removeCommand(fullName);
    }
  });
});
