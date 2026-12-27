import { describe, expect, it, spyOn } from 'bun:test';

import { getCommandManager } from '@modules/commands';
import { CommandExecutor } from '../../src/commands/executor/CommandExecutor';

describe('CommandExecutor 数值选项序列化', () => {
  it('executeWithOptions 保留 number/string/true 选项并忽略 false', async () => {
    const manager = getCommandManager();
    const spy = spyOn(manager, 'executeCommand').mockResolvedValue({
      success: true,
    } as never);

    try {
      const executor = new CommandExecutor();
      await executor.executeWithOptions(
        '/run base',
        {},
        { limit: 5, zero: 0, verbose: true, label: 'x', skip: false }
      );

      const lastCall = spy.mock.calls.at(-1);
      expect(lastCall?.[0]).toBe('run');
      expect(lastCall?.[1]).toBe('base --limit 5 --zero 0 --verbose --label x');
    } finally {
      spy.mockRestore();
    }
  });

  it('executeParsed 同样保留数值选项', async () => {
    const manager = getCommandManager();
    const spy = spyOn(manager, 'executeCommand').mockResolvedValue({
      success: true,
    } as never);

    try {
      const executor = new CommandExecutor();
      await executor.executeParsed(
        {
          name: 'run',
          args: ['base'],
          options: { count: 3, flag: true, off: false },
        } as never,
        {}
      );

      const lastCall = spy.mock.calls.at(-1);
      expect(lastCall?.[0]).toBe('run');
      expect(lastCall?.[1]).toBe('base --count 3 --flag');
    } finally {
      spy.mockRestore();
    }
  });

  it('enableOptions=false 时仍忽略全部选项', async () => {
    const manager = getCommandManager();
    const spy = spyOn(manager, 'executeCommand').mockResolvedValue({
      success: true,
    } as never);

    try {
      const executor = new CommandExecutor({ enableOptions: false });
      await executor.executeWithOptions('/run base', {}, { limit: 5 });

      const lastCall = spy.mock.calls.at(-1);
      expect(lastCall?.[0]).toBe('run');
      expect(lastCall?.[1]).toBe('base');
    } finally {
      spy.mockRestore();
    }
  });
});
