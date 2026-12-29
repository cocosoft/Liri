/**
 * #1990：CLI CommandCompleter 子命令表原型键安全。
 */
import { describe, expect, it } from 'bun:test';
import { CommandCompleter } from '../../src/cli/completion';

describe('#1990 CLI CommandCompleter 原型键', () => {
  it('原型键 getSubcommands 返回 []，complete 不抛错', () => {
    const completer = new CommandCompleter();
    for (const key of [
      'toString',
      'constructor',
      '__proto__',
      'hasOwnProperty',
    ]) {
      expect(completer.getSubcommands(key)).toEqual([]);
    }
    expect(() => completer.complete('toString x')).not.toThrow();
    expect(completer.complete('toString x')).toEqual([]);
  });

  it('addSubcommand 对 constructor 正常添加并可补全', () => {
    const completer = new CommandCompleter();
    expect(() =>
      completer.addSubcommand('constructor', {
        value: 'x',
        label: 'x',
        description: 'x',
      })
    ).not.toThrow();
    expect(completer.getSubcommands('constructor').map((i) => i.value)).toEqual(
      ['x']
    );
    expect(completer.complete('constructor ').map((i) => i.value)).toEqual([
      'x',
    ]);
  });
});
