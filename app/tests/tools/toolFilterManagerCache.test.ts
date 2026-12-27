import { describe, expect, it } from 'bun:test';

import { ToolFilterManager } from '../../src/tools/ToolFilterManager';
import { ToolRegistry } from '@modules/tool/ToolRegistry';

function makeTool(name: string): never {
  return {
    name,
    aliases: [],
    getInfo: () => ({
      name,
      description: '',
      params: [],
      enabled: true,
      readOnly: false,
      destructive: false,
      aliases: [],
      searchTips: [],
    }),
    isEnabled: () => true,
    isReadOnly: () => false,
    isConcurrencySafe: () => true,
  } as never;
}

describe('ToolFilterManager 缓存过滤明细', () => {
  it('缓存命中保留 filteredTools 且 getFilterStats 统计正确', () => {
    const registry = new ToolRegistry();
    registry.registerTool(makeTool('blocked'));
    const filter = new ToolFilterManager(registry);
    filter.addDenyRule({ name: 'deny-blocked', pattern: 'blocked' });

    const first = filter.getFilteredTools();
    expect(first.tools).toEqual([]);
    expect(first.filteredTools).toHaveLength(1);
    expect(first.filteredTools[0]?.filterType).toBe('deny_rule');

    const second = filter.getFilteredTools();
    expect(second.tools).toEqual([]);
    expect(second.filteredTools).toHaveLength(1);
    expect(second.filteredTools[0]?.tool.name).toBe('blocked');

    expect(filter.getFilterStats().filteredByDenyRule).toBe(1);

    filter.invalidateCache();
    const third = filter.getFilteredTools();
    expect(third.filteredTools).toHaveLength(1);
  });

  it('无过滤规则时 filteredTools 为空且缓存命中一致', () => {
    const registry = new ToolRegistry();
    registry.registerTool(makeTool('allowed'));
    const filter = new ToolFilterManager(registry);

    expect(filter.getFilteredTools().filteredTools).toEqual([]);
    const again = filter.getFilteredTools();
    expect(again.tools).toHaveLength(1);
    expect(again.filteredTools).toEqual([]);
  });
});
