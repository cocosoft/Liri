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
      concurrencySafe: false,
    }),
    isEnabled: () => true,
    isReadOnly: () => false,
    isConcurrencySafe: () => false,
  } as never;
}

function setup(): ToolFilterManager {
  const registry = new ToolRegistry();
  registry.registerTool(makeTool('healthy_tool'));
  registry.registerTool(makeTool('blocked_tool'));
  const filter = new ToolFilterManager(registry);
  filter.addDenyRule({
    name: 'deny',
    pattern: 'blocked_*',
    reason: 'blocked',
  });
  return filter;
}

describe('ToolFilterManager 过滤缓存引用隔离', () => {
  it('修改首次返回结果不影响缓存与过滤统计', () => {
    const filter = setup();

    const first = filter.getFilteredTools();
    expect(first.tools.map((tool) => tool.name)).toEqual(['healthy_tool']);
    expect(first.filteredTools).toHaveLength(1);

    first.tools.push(makeTool('injected'));
    first.filteredTools.length = 0;

    const second = filter.getFilteredTools();
    expect(second.tools.map((tool) => tool.name)).toEqual(['healthy_tool']);
    expect(second.filteredTools).toHaveLength(1);
    expect(second.filteredTools[0]?.reason).toBe('blocked');
    expect(filter.getFilterStats().filteredByDenyRule).toBe(1);
  });

  it('修改缓存命中返回的明细不影响后续读取', () => {
    const filter = setup();
    filter.getFilteredTools();

    const cached = filter.getFilteredTools();
    cached.filteredTools[0].reason = 'hacked';

    expect(filter.getFilteredTools().filteredTools[0]?.reason).toBe('blocked');
  });
});
