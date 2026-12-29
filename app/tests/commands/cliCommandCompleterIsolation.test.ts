/**
 * #1974：CLI CommandCompleter getAllCommands/getSubcommands 返回副本。
 */
import { describe, expect, it } from 'bun:test';
import { CommandCompleter } from '../../src/cli/completion';

describe('#1974 CLI CommandCompleter 引用隔离', () => {
  it('修改 getSubcommands 返回数组/条目不影响内部状态', () => {
    const completer = new CommandCompleter();
    const subs = completer.getSubcommands('memory');
    expect(subs.length).toBeGreaterThan(0);
    subs[0]!.value = 'hacked';
    subs.length = 0;
    expect(completer.getSubcommands('memory').length).toBeGreaterThan(0);
    expect(completer.getSubcommands('memory')[0]?.value).not.toBe('hacked');
  });

  it('修改 getAllCommands 返回数组/条目不影响补全结果', () => {
    const completer = new CommandCompleter();
    const before = completer.getAllCommands();
    const length = before.length;
    before[0]!.value = 'hacked';
    before.length = 0;
    const after = completer.getAllCommands();
    expect(after.length).toBe(length);
    expect(after[0]?.value).not.toBe('hacked');
  });
});
