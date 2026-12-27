/**
 * MCP 市场 HTTP 处理器回归（#112）
 *
 * 锁住：路径参数解码、enabled 严格布尔校验、toggleTool 缺省 server 按工具归属解析。
 */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from 'bun:test';
import type http from 'node:http';
import { mcpSystem } from '@openliri/mcp';
import { getMCPServerManager } from '@openliri/mcp/MCPServerManager';
import { MCPServerStatus } from '@openliri/mcp/types';
import type { ServerDetail } from '@openliri/mcp';

const DECODED_ID = 'owner/repo';
const ENCODED_ID = 'owner%2Frepo';

const calls = {
  detail: [] as string[],
  install: [] as string[],
  uninstall: [] as string[],
  toggleServer: [] as Array<[string, boolean]>,
  toggleTool: [] as Array<[string, string, boolean]>,
};

const marketplace = mcpSystem.marketplace;
let installError: Error | null = null;
let uninstallError: Error | null = null;
const spies = [
  spyOn(marketplace, 'getServerDetail').mockImplementation(async (id) => {
    calls.detail.push(id);
    return null;
  }),
  spyOn(marketplace, 'install').mockImplementation(async (id) => {
    if (installError) throw installError;
    calls.install.push(id);
  }),
  spyOn(marketplace, 'uninstall').mockImplementation(async (id) => {
    if (uninstallError) throw uninstallError;
    calls.uninstall.push(id);
  }),
  spyOn(marketplace, 'toggleServer').mockImplementation(async (id, enabled) => {
    calls.toggleServer.push([id, enabled]);
  }),
  spyOn(marketplace, 'toggleTool').mockImplementation(
    async (serverName, toolName, enabled) => {
      calls.toggleTool.push([serverName, toolName, enabled]);
    }
  ),
];

afterAll(() => {
  for (const spy of spies) spy.mockRestore();
});

const OWNER_SERVER = '__marketplace_test_owner__';

beforeEach(() => {
  calls.detail = [];
  calls.install = [];
  calls.uninstall = [];
  calls.toggleServer = [];
  calls.toggleTool = [];
  installError = null;
  uninstallError = null;
});

afterEach(() => {
  getMCPServerManager().removeServer(OWNER_SERVER);
});

const {
  handleMCPMarketplaceServerDetail,
  handleMCPInstallServer,
  handleMCPUninstallServer,
  handleMCPVerifyServer,
  handleMCPToggleServer,
  handleMCPToggleTool,
} =
  await import('../../src/infrastructure/http/handlers/mcp-marketplace-handlers');

function makeReq(method: string, body?: unknown): http.IncomingMessage {
  const bodyJson = body === undefined ? '' : JSON.stringify(body);
  return {
    method,
    url: '/',
    headers: {},
    on(event: string, cb: (chunk?: unknown) => void) {
      if (event === 'data' && bodyJson) cb(Buffer.from(bodyJson));
      if (event === 'end') queueMicrotask(() => cb());
      return this;
    },
  } as unknown as http.IncomingMessage;
}

function makeRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: Record<string, unknown> };
} {
  let status = 0;
  let text = '';
  const res = {
    writeHead: (code: number) => {
      status = code;
      return res;
    },
    end: (chunk?: string | Buffer) => {
      text += chunk?.toString() ?? '';
      return res;
    },
    setHeader: () => res,
  } as unknown as http.ServerResponse;
  return {
    res,
    read: () => ({
      status,
      body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
    }),
  };
}

describe('MCP 市场 handler 回归（#112）', () => {
  test('详情 / 安装 / 卸载使用解码后的 serverId', async () => {
    let { res } = makeRes();
    await handleMCPMarketplaceServerDetail(makeReq('GET'), res, ENCODED_ID);
    expect(calls.detail).toEqual([DECODED_ID]);

    ({ res } = makeRes());
    await handleMCPInstallServer(makeReq('POST'), res, ENCODED_ID);
    expect(calls.install).toEqual([DECODED_ID]);

    ({ res } = makeRes());
    await handleMCPUninstallServer(makeReq('POST'), res, ENCODED_ID);
    expect(calls.uninstall).toEqual([DECODED_ID]);
  });

  test('验证未安装服务器返回 404 与 mcp_server_not_found', async () => {
    const spy = spyOn(marketplace, 'getInstalledServerDetail').mockReturnValue({
      server: null,
      metadata: null,
      connected: false,
    } as never);
    try {
      const { res, read } = makeRes();
      await handleMCPVerifyServer(makeReq('POST'), res, ENCODED_ID);
      const result = read();
      expect(result.status).toBe(404);
      expect(result.body.error).toEqual(
        expect.objectContaining({ code: 'mcp_server_not_found' })
      );
    } finally {
      spy.mockRestore();
    }
  });

  test('重复安装返回 409；卸载未安装返回 404', async () => {
    installError = new Error('MCP 服务器 "x" 已安装');
    let { res, read } = makeRes();
    await handleMCPInstallServer(makeReq('POST'), res, ENCODED_ID);
    expect(read().status).toBe(409);
    expect(read().body.error).toEqual(
      expect.objectContaining({ code: 'mcp_server_exists' })
    );
    expect(calls.install).toEqual([]);
    installError = null;

    uninstallError = new Error('服务器 "x" 未安装');
    ({ res, read } = makeRes());
    await handleMCPUninstallServer(makeReq('POST'), res, ENCODED_ID);
    expect(read().status).toBe(404);
    expect(read().body.error).toEqual(
      expect.objectContaining({ code: 'mcp_server_not_found' })
    );
    expect(calls.uninstall).toEqual([]);
    uninstallError = null;
  });

  test('非法百分号编码返回 400', async () => {
    const { res, read } = makeRes();
    await handleMCPMarketplaceServerDetail(makeReq('GET'), res, '%E0%A4%A');
    expect(read().status).toBe(400);
    expect(calls.detail).toEqual([]);
  });

  test('toggle 仅接受布尔 enabled；字符串 false 返回 400 且不落操作', async () => {
    const { res, read } = makeRes();
    await handleMCPToggleServer(
      makeReq('POST', { enabled: 'false' }),
      res,
      ENCODED_ID
    );
    expect(read().status).toBe(400);
    expect(calls.toggleServer).toEqual([]);

    const ok = makeRes();
    await handleMCPToggleServer(
      makeReq('POST', { enabled: false }),
      ok.res,
      ENCODED_ID
    );
    expect(ok.read().status).toBe(200);
    expect(calls.toggleServer).toEqual([[DECODED_ID, false]]);
  });

  test('toggleTool 缺省 server 时按已连接工具归属解析', async () => {
    const manager = getMCPServerManager();
    manager.addServer(OWNER_SERVER, { type: 'stdio', command: 'noop' });
    manager.setProjection(OWNER_SERVER, {
      status: MCPServerStatus.CONNECTED,
      tools: [
        {
          name: 'owned/tool',
          description: 'demo',
          inputSchema: {},
        },
      ],
    });

    const { res, read } = makeRes();
    await handleMCPToggleTool(
      makeReq('PATCH', { enabled: true }),
      res,
      'owned%2Ftool'
    );
    expect(read().status).toBe(200);
    expect(calls.toggleTool).toEqual([[OWNER_SERVER, 'owned/tool', true]]);
  });

  test('toggleTool 显式 server 校验服务器与工具存在，无效返回 404 且不落操作', async () => {
    const manager = getMCPServerManager();
    manager.addServer(OWNER_SERVER, { type: 'stdio', command: 'noop' });
    manager.setProjection(OWNER_SERVER, {
      status: MCPServerStatus.CONNECTED,
      tools: [
        {
          name: 'owned/tool',
          description: 'demo',
          inputSchema: {},
        },
      ],
    });

    let { res, read } = makeRes();
    await handleMCPToggleTool(
      makeReq('PATCH', { enabled: false, server: OWNER_SERVER }),
      res,
      'owned%2Ftool'
    );
    expect(read().status).toBe(200);
    expect(calls.toggleTool).toEqual([[OWNER_SERVER, 'owned/tool', false]]);
    calls.toggleTool = [];

    ({ res, read } = makeRes());
    await handleMCPToggleTool(
      makeReq('PATCH', { enabled: true, server: 'missing-srv' }),
      res,
      'owned%2Ftool'
    );
    expect(read().status).toBe(404);
    expect(calls.toggleTool).toEqual([]);

    ({ res, read } = makeRes());
    await handleMCPToggleTool(
      makeReq('PATCH', { enabled: true, server: OWNER_SERVER }),
      res,
      'other-tool'
    );
    expect(read().status).toBe(404);
    expect(calls.toggleTool).toEqual([]);
  });

  test('toggleTool enabled 非布尔返回 400；无法唯一确定归属返回 400', async () => {
    let { res, read } = makeRes();
    await handleMCPToggleTool(
      makeReq('PATCH', { enabled: 'true', server: 'srv' }),
      res,
      'tool-a'
    );
    expect(read().status).toBe(400);
    expect(calls.toggleTool).toEqual([]);

    ({ res, read } = makeRes());
    await handleMCPToggleTool(
      makeReq('PATCH', { enabled: true }),
      res,
      'unknown-tool'
    );
    expect(read().status).toBe(400);
    expect(calls.toggleTool).toEqual([]);
  });
});
