/** #1993：ToolFilterManager.addMCPToolSource 防御性拷贝。 */
import { describe, expect, it } from 'bun:test';
import { ToolFilterManager } from '@openliri/tool/ToolFilterManager';
import { ToolRegistry } from '@modules/tool/ToolRegistry';

describe('#1993 MCP 工具源引用隔离', () => {
  it('修改入参 source/tools 不影响内部合并结果', () => {
    const registry = new ToolRegistry();
    const filter = new ToolFilterManager(registry);
    const tool = { name: 'mcp_x', aliases: [] } as never;
    const tools = [tool];
    const source = { serverName: 'srv', tools };
    filter.addMCPToolSource(source);
    expect(filter.getFilteredTools(false).tools.map((t) => t.name)).toEqual([
      'mcp_x',
    ]);
    tools.length = 0;
    source.serverName = 'changed';
    filter.invalidateCache();
    expect(filter.getFilteredTools(false).tools.map((t) => t.name)).toEqual([
      'mcp_x',
    ]);
  });
});
