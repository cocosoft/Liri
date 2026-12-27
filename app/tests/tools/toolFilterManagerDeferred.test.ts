import { describe, expect, it } from 'bun:test';

import { ToolFilterManager } from '../../src/tools/ToolFilterManager';
import { ToolRegistry } from '@modules/tool/ToolRegistry';

interface FakeToolOptions {
  alwaysLoad?: boolean;
  shouldDefer?: boolean;
  deferred?: boolean;
  isMcp?: boolean;
}

function makeTool(name: string, options: FakeToolOptions = {}): never {
  return {
    name,
    aliases: [],
    shouldDefer: options.shouldDefer,
    alwaysLoad: options.alwaysLoad,
    isMcp: options.isMcp,
    getInfo: () => ({
      name,
      description: '',
      params: [],
      enabled: true,
      readOnly: false,
      destructive: false,
      concurrencySafe: false,
      deferred: options.deferred ?? false,
      alwaysLoad: options.alwaysLoad ?? false,
    }),
    isEnabled: () => true,
    isReadOnly: () => false,
    isConcurrencySafe: () => false,
  } as never;
}

describe('ToolFilterManager.getDeferredTools 统一判定', () => {
  it('alwaysLoad 优先、MCP 默认延迟、tool_search 排除、普通 shouldDefer 保留', () => {
    const registry = new ToolRegistry();
    registry.registerTool(
      makeTool('always_deferred', {
        alwaysLoad: true,
        shouldDefer: true,
        deferred: true,
      })
    );
    registry.registerTool(makeTool('mcp_tool', { isMcp: true }));
    registry.registerTool(makeTool('tool_search', { shouldDefer: true }));
    registry.registerTool(makeTool('normal_deferred', { shouldDefer: true }));

    const filter = new ToolFilterManager(registry);
    const deferredNames = filter
      .getDeferredTools()
      .map((tool) => tool.name)
      .sort();
    expect(deferredNames).toEqual(['mcp_tool', 'normal_deferred']);
    expect(filter.getAlwaysLoadTools().map((tool) => tool.name)).toContain(
      'always_deferred'
    );
  });
});
