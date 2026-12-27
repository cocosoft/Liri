/**
 * MCP 工具禁用执行层生效回归（#175）
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { McpToolWrapper } from '@openliri/mcp/McpToolWrapper';
import { MCPToolBridge } from '@openliri/mcp/MCPToolBridge';
import { mcpConnectionManager } from '@openliri/mcp/MCPConnectionManager';
import { mcpMarketplace } from '@openliri/mcp';

describe('McpToolWrapper 启用判定（#175）', () => {
  test('默认启用；传入判定回调为 false 时 isEnabled=false', () => {
    const toolData = {
      name: 'tool-a',
      description: 'demo',
      inputJSONSchema: { type: 'object' as const },
    };
    const defaultWrapper = new McpToolWrapper('srv', toolData, () => undefined);
    expect(defaultWrapper.isEnabled()).toBe(true);

    let enabled = false;
    const dynamicWrapper = new McpToolWrapper(
      'srv',
      toolData,
      () => undefined,
      () => enabled
    );
    expect(dynamicWrapper.isEnabled()).toBe(false);
    enabled = true;
    expect(dynamicWrapper.isEnabled()).toBe(true);
  });

  test('MCPToolBridge 注册时接入 marketplace 禁用状态且实时生效', async () => {
    const getAllSpy = spyOn(
      mcpConnectionManager,
      'getAllTools'
    ).mockReturnValue(
      new Map([
        [
          'srv',
          {
            tools: [
              {
                name: 'tool-a',
                description: 'demo',
                inputJSONSchema: {},
              },
            ],
          },
        ],
      ]) as never
    );
    const getServerSpy = spyOn(
      mcpConnectionManager,
      'getServer'
    ).mockReturnValue({ type: 'connected' } as never);
    let disabled = true;
    const disabledSpy = spyOn(
      mcpMarketplace,
      'isToolDisabled'
    ).mockImplementation(
      (serverName, toolName) =>
        disabled && serverName === 'srv' && toolName === 'tool-a'
    );

    const bridge = new MCPToolBridge();
    const registered: Array<{ name: string; isEnabled?: () => boolean }> = [];
    try {
      await bridge.initialize({
        registerTool: (tool) => {
          registered.push(tool as never);
        },
        unregisterTool: () => {},
      });
      expect(registered).toHaveLength(1);
      expect(registered[0]?.isEnabled?.()).toBe(false);
      disabled = false;
      expect(registered[0]?.isEnabled?.()).toBe(true);
    } finally {
      await bridge.cleanup();
      getAllSpy.mockRestore();
      getServerSpy.mockRestore();
      disabledSpy.mockRestore();
    }
  });
});
