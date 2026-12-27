import { describe, expect, it, spyOn } from 'bun:test';

import { CommandExecutor } from '../../src/commands/executor/CommandExecutor';
import { commandRegistry } from '@modules/commands';
import type {
  Command,
  CommandContext,
  CommandResult,
} from '../../src/commands/types/index';

let sequence = 0;

function uniqueName(prefix: string): string {
  sequence += 1;
  return `__cmdexecutor_test_${prefix}_${Date.now()}_${sequence}`;
}

function registerTestCommand(
  name: string,
  execute: (args: string, context: CommandContext) => Promise<CommandResult>
): void {
  const command: Command = {
    type: 'action',
    name,
    description: 'command executor timeout test',
    loadedFrom: 'builtin',
    load: async () => ({ execute }),
  };
  expect(commandRegistry.register(command)).toBe(true);
}

describe('CommandExecutor.executeWithTimeout 定时器清理', () => {
  it('快速成功命令完成后清理超时定时器', async () => {
    const name = uniqueName('fast');
    registerTestCommand(name, async () => ({ success: true, data: 'ok' }));
    const clearSpy = spyOn(globalThis, 'clearTimeout');
    try {
      const executor = new CommandExecutor({ timeout: 500 });
      const result = await executor.executeWithTimeout(name, {}, 500);

      expect(result.success).toBe(true);
      expect(clearSpy).toHaveBeenCalled();
    } finally {
      clearSpy.mockRestore();
      commandRegistry.removeCommand(name);
    }
  });

  it('timeout 参数覆盖默认值并返回超时错误', async () => {
    const name = uniqueName('slow');
    registerTestCommand(name, () => new Promise<never>(() => {}));
    const clearSpy = spyOn(globalThis, 'clearTimeout');
    try {
      const executor = new CommandExecutor({ timeout: 60_000 });
      const startedAt = Date.now();
      const result = await executor.executeWithTimeout(name, {}, 20);

      expect(Date.now() - startedAt).toBeLessThan(1000);
      expect(result.success).toBe(false);
      expect(result.error).toContain('Command execution timeout (20ms)');
      expect(clearSpy).toHaveBeenCalled();
    } finally {
      clearSpy.mockRestore();
      commandRegistry.removeCommand(name);
    }
  });

  it('未传 timeout 时沿用 executor 默认超时', async () => {
    const name = uniqueName('defaultslow');
    registerTestCommand(name, () => new Promise<never>(() => {}));
    try {
      const executor = new CommandExecutor({ timeout: 20 });
      const result = await executor.executeWithTimeout(name, {});

      expect(result.success).toBe(false);
      expect(result.error).toContain('Command execution timeout (20ms)');
    } finally {
      commandRegistry.removeCommand(name);
    }
  });
});
