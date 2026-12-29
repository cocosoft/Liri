/**
 * #1927：参数补全不得混入命令分类建议（无关/重复值）。
 */
import { describe, expect, it } from 'bun:test';
import { CommandCompletionManager } from '../../src/commands/completion/CommandCompletionManager';
import { CommandRegistry } from '../../src/commands/registry/CommandRegistry';
import type { Command } from '../../src/commands/types/index';

function setup(): CommandCompletionManager {
  const registry = new CommandRegistry();
  for (const name of ['edit', 'help', 'advisor']) {
    registry.register({
      type: 'action',
      name,
      description: name,
      loadedFrom: 'builtin',
    } as Command);
  }
  return new CommandCompletionManager(registry);
}

describe('#1927 参数补全分类泄漏', () => {
  it('/edit 双空格不混入 help/edit 分类建议且无重复', () => {
    const values = setup()
      .getCompletions('/edit  ')
      .map((i) => i.value);
    expect(values).not.toContain('help');
    expect(values).not.toContain('edit');
    expect(new Set(values).size).toBe(values.length);
  });

  it('/advisor 双空格不混入无关分类命令；单空格参数选项保留', () => {
    const manager = setup();
    const doubleSpace = manager
      .getCompletions('/advisor  ')
      .map((i) => i.value);
    expect(doubleSpace).not.toContain('help');
    expect(doubleSpace).not.toContain('edit');
    expect(new Set(doubleSpace).size).toBe(doubleSpace.length);
    expect(manager.getCompletions('/advisor ').map((i) => i.value)).toEqual([
      'code',
      'performance',
      'security',
    ]);
  });
});
