import { describe, expect, it } from 'bun:test';

import { CommandLoaderRegistry } from '../../src/commands/loader/CommandLoader';
import { CommandManager } from '../../src/commands/manager/CommandManager';
import { CommandRegistry } from '../../src/commands/registry/CommandRegistry';
import type { Command } from '../../src/commands/types/index';

function makeCommand(availability?: string[]): Command {
  return {
    type: 'action',
    name: 'availability_cmd',
    description: '',
    loadedFrom: 'builtin',
    ...(availability ? { availability } : {}),
  };
}

describe('CommandManager.meetsAvailabilityRequirement 多环境判定', () => {
  it('任一声明环境可用即通过，结果与数组顺序无关', () => {
    const manager = new CommandManager(
      new CommandRegistry(),
      new CommandLoaderRegistry()
    );
    const savedBridge = process.env.BRIDGE_MODE;

    try {
      process.env.BRIDGE_MODE = 'false';
      expect(
        manager.meetsAvailabilityRequirement(makeCommand(['bridge', 'console']))
      ).toBe(true);
      expect(
        manager.meetsAvailabilityRequirement(makeCommand(['console', 'bridge']))
      ).toBe(true);
      expect(
        manager.meetsAvailabilityRequirement(makeCommand(['bridge']))
      ).toBe(false);

      process.env.BRIDGE_MODE = 'true';
      expect(
        manager.meetsAvailabilityRequirement(makeCommand(['bridge']))
      ).toBe(true);

      expect(manager.meetsAvailabilityRequirement(makeCommand())).toBe(true);
      expect(manager.meetsAvailabilityRequirement(makeCommand([]))).toBe(false);
    } finally {
      if (savedBridge === undefined) {
        delete process.env.BRIDGE_MODE;
      } else {
        process.env.BRIDGE_MODE = savedBridge;
      }
    }
  });
});
