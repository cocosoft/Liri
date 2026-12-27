import { describe, expect, it } from 'bun:test';

import { ToolRegistry } from '@modules/tool/ToolRegistry';
import type { ToolParam } from '@openliri/infra/utils/toolContract/Tool';

interface FakeToolOptions {
  aliases?: string[];
  description?: string;
  searchHint?: string;
  params?: ToolParam[];
}

function makeTool(name: string, options: FakeToolOptions = {}): never {
  const aliases = options.aliases ?? [];
  const params = options.params ?? [];
  return {
    name,
    aliases,
    description: options.description ?? '',
    searchHint: options.searchHint,
    params,
    getInfo: () => ({
      name,
      description: options.description ?? '',
      params,
      aliases,
      searchHint: options.searchHint,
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

describe('ToolRegistry.searchTools 边界与别名评分', () => {
  it('显式 limit 0/负数/NaN 返回空数组，正数与省略保持语义', () => {
    const registry = new ToolRegistry();
    registry.registerTool(makeTool('tool_a'));
    registry.registerTool(makeTool('tool_b'));

    expect(registry.searchTools({ query: '', limit: 0 })).toEqual([]);
    expect(registry.searchTools({ query: '', limit: -1 })).toEqual([]);
    expect(registry.searchTools({ query: '', limit: Number.NaN })).toEqual([]);
    expect(registry.searchTools({ query: '', limit: 1 })).toHaveLength(1);
    expect(registry.searchTools('')).toHaveLength(2);
  });

  it('别名精确匹配优先于靠前的部分匹配别名', () => {
    const registry = new ToolRegistry();
    registry.registerTool(makeTool('beta', { aliases: ['foobar'] }));
    registry.registerTool(makeTool('alpha', { aliases: ['foobar', 'foo'] }));

    const results = registry.searchTools('foo');
    expect(results.map((tool) => tool.name)).toEqual(['alpha', 'beta']);
  });

  it('name 精确命中优先于描述命中且正数 limit 保持截断', () => {
    const registry = new ToolRegistry();
    registry.registerTool(
      makeTool('desc_tool', { description: 'exact description' })
    );
    registry.registerTool(makeTool('exact'));

    const results = registry.searchTools({ query: 'exact', limit: 1 });
    expect(results.map((tool) => tool.name)).toEqual(['exact']);
  });
});
