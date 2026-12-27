import { describe, expect, it } from 'bun:test';

import { CommandLoaderRegistry } from '../../src/commands/loader/CommandLoader';
import { CommandManager } from '../../src/commands/manager/CommandManager';
import { CommandRegistry } from '../../src/commands/registry/CommandRegistry';
import type { Command } from '../../src/commands/types/index';

function makeCommand(name: string, extra: Partial<Command> = {}): Command {
  return {
    type: 'action',
    name,
    description: '',
    loadedFrom: 'builtin',
    ...extra,
  };
}

function makeManager(commands: Command[]): CommandManager {
  const registry = new CommandRegistry();
  for (const command of commands) {
    registry.register(command);
  }
  return new CommandManager(registry, new CommandLoaderRegistry());
}

describe('CommandManager.executeCommand 检查异常收敛', () => {
  it('isEnabled 抛错时返回失败结果而非 reject', async () => {
    const manager = makeManager([
      makeCommand('boom', {
        isEnabled: () => {
          throw new Error('enabled failed');
        },
      }),
    ]);

    const result = await manager.executeCommand('boom', '', {});
    expect(result.success).toBe(false);
    expect(result.error).toContain('enabled failed');
  });

  it('isEnabled false 与可用性不满足仍返回原错误文案', async () => {
    const savedBridge = process.env.BRIDGE_MODE;
    try {
      process.env.BRIDGE_MODE = 'false';
      const manager = makeManager([
        makeCommand('disabled', { isEnabled: () => false }),
        makeCommand('env_limited', { availability: ['bridge'] }),
      ]);

      const disabled = await manager.executeCommand('disabled', '', {});
      expect(disabled.success).toBe(false);
      expect(disabled.error).toBe('Command disabled is not enabled');

      const unavailable = await manager.executeCommand('env_limited', '', {});
      expect(unavailable.success).toBe(false);
      expect(unavailable.error).toContain(
        'not available in current environment'
      );
    } finally {
      if (savedBridge === undefined) {
        delete process.env.BRIDGE_MODE;
      } else {
        process.env.BRIDGE_MODE = savedBridge;
      }
    }
  });

  it('正常命令执行保持成功', async () => {
    const manager = makeManager([
      makeCommand('normal', {
        load: async () =>
          ({
            execute: async () => ({ success: true, data: 'ok' }),
          }) as never,
      }),
    ]);

    const result = await manager.executeCommand('normal', '', {});
    expect(result.success).toBe(true);
    expect(result.data).toBe('ok');
  });
});
