import { describe, expect, it, spyOn } from 'bun:test';

import { CommandCompletionManager } from '../../src/commands/completion/CommandCompletionManager';
import { CommandRegistry } from '../../src/commands/registry/CommandRegistry';
import { commandHistoryManager } from '@modules/commands';

describe('CommandCompletionManager 历史补全去重', () => {
  it('相同命令重复历史只输出一次，不同参数保留为不同项', () => {
    const spy = spyOn(commandHistoryManager, 'getHistory').mockImplementation(
      () =>
        [
          { command: 'help', args: '', timestamp: 1, success: true },
          { command: 'help', args: '', timestamp: 2, success: true },
          { command: 'help', args: 'foo', timestamp: 3, success: true },
        ] as never
    );

    try {
      const completion = new CommandCompletionManager(new CommandRegistry());

      expect(completion.getRecentCommands().map((item) => item.value)).toEqual([
        '/help foo',
        '/help',
      ]);
      expect(completion.getCompletions('he').map((item) => item.value)).toEqual(
        ['/help', '/help foo']
      );
    } finally {
      spy.mockRestore();
    }
  });
});
