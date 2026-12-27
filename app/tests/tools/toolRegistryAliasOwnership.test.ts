import { describe, expect, it } from 'bun:test';

import { ToolRegistry } from '@modules/tool/ToolRegistry';
import type { Tool } from '../../src/tools/types/Tool';

function makeTool(name: string, aliases: string[] = []): Tool {
  return { name, aliases } as unknown as Tool;
}

describe('ToolRegistry 别名归属清理', () => {
  it('注销工具时不得误删其他工具的被冲突跳过别名', () => {
    const registry = new ToolRegistry();
    const a = makeTool('a', ['shared']);
    const b = makeTool('b', ['shared']);

    registry.registerTool(a);
    registry.registerTool(b);
    expect(registry.getTool('shared')).toBe(a);

    registry.unregisterTool('b');

    expect(registry.getTool('shared')).toBe(a);
    expect(registry.getTool('b')).toBeUndefined();
  });

  it('同名覆盖注册后清理旧别名并启用新别名', () => {
    const registry = new ToolRegistry();
    const oldTool = makeTool('alpha', ['old']);
    const newTool = makeTool('alpha', ['new']);

    registry.registerTool(oldTool);
    expect(registry.getTool('old')).toBe(oldTool);

    registry.registerTool(newTool);

    expect(registry.getTool('alpha')).toBe(newTool);
    expect(registry.getTool('new')).toBe(newTool);
    expect(registry.getTool('old')).toBeUndefined();
  });

  it('正常注销仍清理自己的别名且不影响其他工具别名', () => {
    const registry = new ToolRegistry();
    const a = makeTool('a', ['a1', 'a2']);
    const b = makeTool('b', ['b1']);

    registry.registerTool(a);
    registry.registerTool(b);
    registry.unregisterTool('a');

    expect(registry.getTool('a')).toBeUndefined();
    expect(registry.getTool('a1')).toBeUndefined();
    expect(registry.getTool('a2')).toBeUndefined();
    expect(registry.getTool('b')).toBe(b);
    expect(registry.getTool('b1')).toBe(b);
  });

  it('wire 安全别名仍随工具注册与注销', () => {
    const registry = new ToolRegistry();
    const colonTool = makeTool('ns:tool');

    registry.registerTool(colonTool);
    expect(registry.getTool('ns_tool')).toBe(colonTool);

    registry.unregisterTool('ns:tool');
    expect(registry.getTool('ns_tool')).toBeUndefined();
  });
});
