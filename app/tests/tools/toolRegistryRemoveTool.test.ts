import { describe, expect, it } from 'bun:test';

import { ToolRegistry } from '@modules/tool/ToolRegistry';

function makeTool(name: string, aliases: string[] = []): never {
  return { name, aliases } as never;
}

describe('ToolRegistry.removeTool 清理口径', () => {
  it('removeTool 不误删被冲突跳过的其他工具别名', () => {
    const registry = new ToolRegistry();
    const a = makeTool('a', ['shared']);
    const b = makeTool('b', ['shared']);
    registry.registerTool(a);
    registry.registerTool(b);

    registry.removeTool('b');
    expect(registry.getTool('b')).toBeUndefined();
    expect(registry.getTool('shared')).toBe(a);
  });

  it('removeTool 清理自动登记的 wire 安全别名', () => {
    const registry = new ToolRegistry();
    registry.registerTool(makeTool('ns:tool'));
    expect(registry.hasTool('ns_tool')).toBe(true);

    registry.removeTool('ns:tool');
    expect(registry.hasTool('ns_tool')).toBe(false);
    expect(registry.getToolStats().aliases).toBe(0);
  });

  it('removeTool 清理禁用状态，同名重新注册不被误禁用', () => {
    const registry = new ToolRegistry();
    registry.registerTool(makeTool('c'));
    registry.disableTool('c');
    expect(registry.isToolDisabled('c')).toBe(true);

    registry.removeTool('c');
    registry.registerTool(makeTool('c'));
    expect(registry.isToolDisabled('c')).toBe(false);
  });

  it('正常注销自己的别名且保留其他工具别名，未注册名称 no-op', () => {
    const registry = new ToolRegistry();
    registry.registerTool(makeTool('x', ['x1']));
    const y = makeTool('y', ['y1']);
    registry.registerTool(y);

    registry.removeTool('x');
    expect(registry.getTool('x1')).toBeUndefined();
    expect(registry.getTool('y')).toBe(y);
    expect(registry.getTool('y1')).toBe(y);

    expect(() => registry.removeTool('missing')).not.toThrow();
    expect(registry.getTool('y1')).toBe(y);
  });
});
