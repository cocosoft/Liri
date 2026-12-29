import { describe, expect, it } from 'bun:test';

import {
  isVisibleTopLevel,
  resolveGroupDelegation,
} from '../../src/commands/groups/commandGroups';

describe('commandGroups 原型键防护', () => {
  it('原型键不被视为可见顶层命令', () => {
    for (const key of [
      'toString',
      'constructor',
      'hasOwnProperty',
      '__proto__',
    ]) {
      expect(isVisibleTopLevel(key)).toBe(false);
    }
  });

  it('constructor 分组名不抛错且返回 undefined', () => {
    const resolve = () => resolveGroupDelegation('constructor', 'x');
    expect(resolve).not.toThrow();
    expect(resolve()).toBeUndefined();
  });

  it('git 的 toString 子命令不命中继承属性', () => {
    expect(resolveGroupDelegation('git', 'toString')).toBeUndefined();
  });

  it('正常分组改写保持原行为', () => {
    expect(resolveGroupDelegation('git', 'commit -m "x"')).toEqual({
      name: 'commit',
      args: '-m "x"',
    });
    expect(resolveGroupDelegation('usage', 'cost --today')).toEqual({
      name: 'cost',
      args: '--today',
    });
  });
});
