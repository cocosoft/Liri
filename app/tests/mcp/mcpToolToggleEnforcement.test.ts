/**
 * MCP 工具/服务器禁用执行层生效回归（#175 / #221）
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { McpToolWrapper } from '@openliri/mcp/McpToolWrapper';
import { MCPToolBridge } from '@openliri/mcp/MCPToolBridge';
import { mcpConnectionManager } from '@openliri/mcp/MCPConnectionManager';
import { getMCPServerManager } from '@openliri/mcp/MCPServerManager';
import { mcpMarketplace } from '@openliri/mcp';

type ServerEnabledHolder = {
  isServerEnabled?: () => boolean;
};

function stubServerEnabled(getValue: () => boolean): () => void {
  const holder = mcpMarketplace as unknown as ServerEnabledHolder;
  const original = holder.isServerEnabled;
  holder.isServerEnabled = getValue;
  return () => {
    if (original === undefined) delete holder.isServerEnabled;
    else holder.isServerEnabled = original;
  };
}

describe('McpToolWrapper 启用判定（#175 / #221）', () => {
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

  test('MCPToolBridge 注册时接入工具与服务器禁用状态且实时生效', async () => {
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
    let serverEnabled = true;
    let toolDisabled = true;
    const restoreServerEnabled = stubServerEnabled(() => serverEnabled);
    const disabledSpy = spyOn(
      mcpMarketplace,
      'isToolDisabled'
    ).mockImplementation(
      (serverName, toolName) =>
        toolDisabled && serverName === 'srv' && toolName === 'tool-a'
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
      toolDisabled = false;
      expect(registered[0]?.isEnabled?.()).toBe(true);
      serverEnabled = false;
      expect(registered[0]?.isEnabled?.()).toBe(false);
      serverEnabled = true;
      toolDisabled = true;
      expect(registered[0]?.isEnabled?.()).toBe(false);
    } finally {
      await bridge.cleanup();
      getAllSpy.mockRestore();
      getServerSpy.mockRestore();
      disabledSpy.mockRestore();
      restoreServerEnabled();
    }
  });

  test('MCP 工具列表在服务器禁用时标记 enabled=false', async () => {
    const handlers =
      (await import('../../src/infrastructure/http/handlers/mcp-marketplace-handlers')) as unknown as Record<
        string,
        (req: unknown, res: unknown) => Promise<void>
      >;
    const handleMCPListTools = handlers.handleMCPListTools!;
    const manager = getMCPServerManager();
    const infoSpy = spyOn(manager, 'getServerInfos').mockReturnValue([
      {
        name: 'srv',
        tools: [{ name: 'tool-a', description: 'demo', inputSchema: {} }],
      },
    ] as never);
    let serverEnabled = false;
    const restoreServerEnabled = stubServerEnabled(() => serverEnabled);
    const disabledSpy = spyOn(mcpMarketplace, 'isToolDisabled').mockReturnValue(
      false
    );

    const makeRes = () => {
      let status = 0;
      let text = '';
      const res = {
        writeHead: (code: number) => {
          status = code;
          return res;
        },
        end: (chunk?: string) => {
          text += chunk ?? '';
          return res;
        },
      };
      return {
        res,
        read: () =>
          ({ status, body: text ? JSON.parse(text) : {} }) as {
            status: number;
            body: {
              tools: Array<{ enabled: boolean; serverEnabled: boolean }>;
            };
          },
      };
    };
    try {
      let { res, read } = makeRes();
      await handleMCPListTools({ method: 'GET', headers: {} }, res);
      expect(read().body.tools[0]?.enabled).toBe(false);
      expect(read().body.tools[0]?.serverEnabled).toBe(false);

      serverEnabled = true;
      ({ res, read } = makeRes());
      await handleMCPListTools({ method: 'GET', headers: {} }, res);
      expect(read().body.tools[0]?.enabled).toBe(true);
      expect(read().body.tools[0]?.serverEnabled).toBe(true);
    } finally {
      infoSpy.mockRestore();
      disabledSpy.mockRestore();
      restoreServerEnabled();
    }
  });
});
