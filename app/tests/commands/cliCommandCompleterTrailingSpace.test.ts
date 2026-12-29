/**
 * #1970：CLI CommandCompleter 保留尾随空格进入子命令补全。
 */
import { describe, expect, it } from 'bun:test';
import { createCommandCompleter } from '../../src/cli/completion';

function setup() {
  const completer = createCommandCompleter();
  completer.addCommand({ value: 'git', label: 'git', description: 'git' });
  completer.addSubcommand('git', {
    value: 'status',
    label: 'status',
    description: 'status',
  });
  completer.addSubcommand('git', {
    value: 'commit',
    label: 'commit',
    description: 'commit',
  });
  return completer;
}

describe('#1970 CLI CommandCompleter 尾随空格', () => {
  it('git 空格补全子命令；git st 前缀匹配子命令', () => {
    const completer = setup();
    expect(completer.complete('git ').map((i) => i.value)).toEqual([
      'status',
      'commit',
    ]);
    expect(completer.complete('git st').map((i) => i.value)).toEqual([
      'status',
    ]);
  });

  it('git 无空格返回命令补全；空输入/多空格不抛错', () => {
    const completer = setup();
    expect(completer.complete('git').map((i) => i.value)).toContain('git');
    expect(completer.complete('').map((i) => i.value)).toEqual([]);
    expect(() => completer.complete('git   ')).not.toThrow();
  });
});
