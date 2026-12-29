/**
 * #1932：ToolFilterManager 缓存感知注册表工具集变化。
 */
import { describe, expect, it } from 'bun:test';
import { ToolFilterManager } from '@openliri/tool/ToolFilterManager';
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
      deferred: false,
      alwaysLoad: false,
      interruptBehavior: 'block',
    }),
  } as never;
}

describe('#1932 ToolFilterManager 注册表变更缓存失效', () => {
  it('注册/注销/覆盖工具后缓存与统计一致', () => {
    const registry = new ToolRegistry();
    registry.registerTool(makeTool('a'));
    const filter = new ToolFilterManager(registry);
    expect(filter.getFilteredTools().tools.map((t) => t.name)).toEqual(['a']);

    registry.registerTool(makeTool('b'));
    expect(filter.getFilteredTools().tools.map((t) => t.name)).toEqual([
      'a',
      'b',
    ]);
    expect(filter.getFilterStats().totalTools).toBe(2);

    const replacement = makeTool('a');
    registry.registerTool(replacement);
    expect(filter.getFilteredTools().tools[0]).toBe(replacement);

    registry.unregisterTool('b');
    expect(filter.getFilteredTools().tools.map((t) => t.name)).toEqual(['a']);
    expect(filter.getFilterStats().totalTools).toBe(1);
  });
});
