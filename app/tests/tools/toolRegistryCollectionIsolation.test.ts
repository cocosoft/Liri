import { describe, expect, it } from 'bun:test';

import { ToolRegistry } from '@modules/tool/ToolRegistry';

function makeTool(name: string, aliases: string[] = []): never {
  return { name, aliases } as never;
}

describe('ToolRegistry 查询集合与统计引用隔离', () => {
  it('getTools 返回拷贝，注入/删除不影响内部注册表', () => {
    const registry = new ToolRegistry();
    const a = makeTool('a', ['x']);
    registry.registerTool(a);

    const tools = registry.getTools();
    tools.set('injected', makeTool('injected'));
    tools.delete('a');

    expect(registry.getTool('injected')).toBeUndefined();
    expect(registry.getTool('a')).toBe(a);
    expect(registry.getTools().size).toBe(1);
  });

  it('getToolAliases 返回拷贝，篡改不影响别名解析', () => {
    const registry = new ToolRegistry();
    const a = makeTool('a', ['x']);
    registry.registerTool(a);

    const aliases = registry.getToolAliases();
    aliases.delete('x');
    aliases.set('x', 'injected');

    expect(registry.getTool('x')).toBe(a);
    expect(registry.resolveRegisteredName('x')).toBe('a');
    expect(registry.getToolAliases().get('x')).toBe('a');
  });

  it('getAllToolUsageStats/getToolUsageStats 返回值修改不影响内部统计', () => {
    const registry = new ToolRegistry();
    registry.registerTool(makeTool('a', ['x']));

    registry.getAllToolUsageStats().clear();
    const stats = registry.getToolUsageStats('a');
    expect(stats).toBeDefined();
    expect(stats?.usageCount).toBe(0);

    const mutable = stats!;
    mutable.usageCount = 99;
    mutable.failureCount = 99;
    expect(registry.getToolUsageStats('a')?.usageCount).toBe(0);
    expect(registry.getToolUsageStats('a')?.failureCount).toBe(0);

    const fromAll = registry.getAllToolUsageStats().get('a');
    expect(fromAll).toBeDefined();
    fromAll!.usageCount = 42;
    expect(registry.getToolUsageStats('a')?.usageCount).toBe(0);
  });
});
