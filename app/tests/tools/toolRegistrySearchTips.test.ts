import { describe, expect, it } from 'bun:test';

import { ToolRegistry } from '@modules/tool/ToolRegistry';

interface FakeToolOptions {
  searchTips?: string[];
  searchHint?: string;
  description?: string;
}

function makeTool(name: string, options: FakeToolOptions = {}): never {
  return {
    name,
    aliases: [],
    description: options.description ?? 'plain',
    getInfo: () => ({
      name,
      description: options.description ?? 'plain',
      params: [],
      searchTips: options.searchTips,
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

describe('ToolRegistry searchTips 透传', () => {
  it('searchTips 数组透传到 schema 并支持搜索命中', () => {
    const registry = new ToolRegistry();
    registry.registerTool(
      makeTool('tips_tool', { searchTips: ['alpha tip', 'beta'] })
    );

    const schema = registry
      .getToolSchemas()
      .find((s) => s.name === 'tips_tool');
    expect(schema?.searchTips).toEqual(['alpha tip', 'beta']);
    expect(registry.searchTools('alpha tip').map((t) => t.name)).toEqual([
      'tips_tool',
    ]);
  });

  it('仅 searchHint 时保持旧语义', () => {
    const registry = new ToolRegistry();
    registry.registerTool(makeTool('hint_tool', { searchHint: 'hintword' }));

    const schema = registry
      .getToolSchemas()
      .find((s) => s.name === 'hint_tool');
    expect(schema?.searchTips).toEqual(['hintword']);
    expect(registry.searchTools('hintword').map((t) => t.name)).toEqual([
      'hint_tool',
    ]);
  });

  it('searchTips 与 searchHint 共存时 schema 优先 searchTips 且不重复加分', () => {
    const registry = new ToolRegistry();
    registry.registerTool(makeTool('tips_only', { searchTips: ['shared'] }));
    registry.registerTool(
      makeTool('both', {
        searchTips: ['shared'],
        searchHint: 'shared',
      })
    );

    const schema = registry.getToolSchemas().find((s) => s.name === 'both');
    expect(schema?.searchTips).toEqual(['shared']);
    expect(registry.searchTools('shared').map((t) => t.name)).toEqual([
      'tips_only',
      'both',
    ]);
  });

  it('无任何提示时 schema searchTips 为空数组', () => {
    const registry = new ToolRegistry();
    registry.registerTool(makeTool('plain_tool'));

    const schema = registry
      .getToolSchemas()
      .find((s) => s.name === 'plain_tool');
    expect(schema?.searchTips).toEqual([]);
  });
});
