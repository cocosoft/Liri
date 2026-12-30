/**
 * CommandExecutor 选项值引号/有限数/非法 key 回归（issue #2490）。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { CommandExecutor } from '../../src/commands/executor/CommandExecutor';
import { getCommandManager } from '../../src/commands/manager/CommandManager';

let restore: (() => void) | null = null;

afterEach(() => {
  restore?.();
  restore = null;
});

describe('CommandExecutor buildOptionParts（issue #2490）', () => {
  it('含空格值加引号、非有限数与非法 key 忽略，正常值不变', async () => {
    const manager = getCommandManager();
    const spy = spyOn(manager, 'executeCommand').mockResolvedValue({
      success: true,
    } as never);
    restore = () => spy.mockRestore();

    const executor = new CommandExecutor();
    await executor.executeWithOptions(
      '/run base',
      {},
      {
        message: 'hello world',
        quote: 'a"b',
        flag: true,
        nan: Number.NaN,
        inf: Infinity,
        'bad key': 'x',
      }
    );
    const lastCall = spy.mock.calls.at(-1);
    expect(lastCall?.[1]).toBe(
      'base --message "hello world" --quote "a\\"b" --flag'
    );

    await executor.executeParsed(
      {
        name: 'run',
        args: [],
        options: { label: 'x y', count: 3, off: false },
      } as never,
      {}
    );
    const parsedCall = spy.mock.calls.at(-1);
    expect(parsedCall?.[1]).toBe('--label "x y" --count 3');
  });
});
