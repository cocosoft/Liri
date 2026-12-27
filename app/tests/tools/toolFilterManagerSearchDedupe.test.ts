import { describe, expect, it } from 'bun:test';

import { ToolFilterManager } from '../../src/tools/ToolFilterManager';
import { ToolRegistry } from '@modules/tool/ToolRegistry';

interface FakeToolOptions {
  searchTips?: string[];
  searchHint?: string;
  description?: string;
  deferred?: boolean;
}

function makeTool(name: string, options: FakeToolOptions = {}): never {
  const deferred = options.deferred ?? false;
  return {
    name,
    aliases: [],
    shouldDefer: deferred,
    searchHint: options.searchHint,
    getInfo: () => ({
      name,
      description: options.description ?? '',
      params: [],
      searchTips: options.searchTips,
      deferred,
    }),
    isEnabled: () => true,
    isReadOnly: () => false,
    isConcurrencySafe: () => true,
  } as never;
}

describe('ToolFilterManager.searchDeferredTools 去重', () => {
  it('searchTips 与 searchHint 同时命中只返回一次', () => {
    const registry = new ToolRegistry();
    const tool = makeTool('deferred_dup', {
      searchTips: ['needle tip'],
      searchHint: 'needle hint',
      deferred: true,
    });
    registry.registerTool(tool);

    const filter = new ToolFilterManager(registry);
    const results = filter.searchDeferredTools('needle');
    expect(results.map((t) => t.name)).toEqual(['deferred_dup']);
  });

  it('各匹配字段单独命中均返回一次，不匹配不返回', () => {
    const registry = new ToolRegistry();
    registry.registerTool(
      makeTool('tips_only', { searchTips: ['needle tip'], deferred: true })
    );
    registry.registerTool(
      makeTool('hint_only', { searchHint: 'needle hint', deferred: true })
    );
    registry.registerTool(makeTool('needle_name', { deferred: true }));
    registry.registerTool(
      makeTool('desc_only', {
        description: 'needle description',
        deferred: true,
      })
    );

    const filter = new ToolFilterManager(registry);
    expect(
      filter
        .searchDeferredTools('needle')
        .map((t) => t.name)
        .sort()
    ).toEqual(['desc_only', 'hint_only', 'needle_name', 'tips_only']);
    expect(filter.searchDeferredTools('zzz_no_match')).toEqual([]);
  });
});
