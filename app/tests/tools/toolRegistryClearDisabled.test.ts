/**
 * #1931：ToolRegistry.clear 同步清空 disabledTools。
 */
import { describe, expect, it } from 'bun:test';
import { ToolRegistry } from '@modules/tool/ToolRegistry';

describe('#1931 ToolRegistry.clear disabledTools', () => {
  it('disable 后 clear 再同名注册不再处于禁用状态', () => {
    const registry = new ToolRegistry();
    const tool = { name: 'x', aliases: [] } as never;
    registry.registerTool(tool);
    registry.disableTool('x');
    expect(registry.isToolDisabled('x')).toBe(true);

    registry.clear();
    registry.registerTool(tool);
    expect(registry.isToolDisabled('x')).toBe(false);
    expect(registry.getTool('x')).toBe(tool);
  });
});
