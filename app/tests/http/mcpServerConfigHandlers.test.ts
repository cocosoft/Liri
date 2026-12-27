/**
 * MCP 手动配置 HTTP 端点回归（#130）
 *
 * 锁住：新增/更新参数校验、编码 id 解码、未安装 404、重名 409。
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type http from 'node:http';
import { mcpSystem } from '@openliri/mcp';
import {
  isAdminWriteRoute,
  requiresAdminApi,
} from '../../src/infrastructure/http/adminWriteRoutes';

type AddCall = {
  name: string;
  config: Record<string, unknown>;
  meta?: Record<string, unknown>;
};
type UpdateCall = {
  name: string;
  config: Record<string, unknown>;
  meta?: Record<string, unknown>;
};

const calls: { add: AddCall[]; update: UpdateCall[] } = {
  add: [],
  update: [],
};
let addBehavior: (call: AddCall) => Promise<void> = async () => {};
let updateBehavior: (call: UpdateCall) => Promise<void> = async () => {};

const marketplace = mcpSystem.marketplace as unknown as Record<string, unknown>;

const originalAdd = marketplace.addManualServer;
const originalUpdate = marketplace.updateConfig;
const originalGetInstalled = marketplace.getInstalledServers;
const originalGetInstalledDetail = marketplace.getInstalledServerDetail;

marketplace.addManualServer = async (
  name: string,
  config: Record<string, unknown>,
  meta?: Record<string, unknown>
) => {
  const call = { name, config, meta };
  calls.add.push(call);
  await addBehavior(call);
};
marketplace.updateConfig = async (
  name: string,
  config: Record<string, unknown>,
  meta?: Record<string, unknown>
) => {
  const call = { name, config, meta };
  calls.update.push(call);
  await updateBehavior(call);
};

afterAll(() => {
  if (originalAdd === undefined) delete marketplace.addManualServer;
  else marketplace.addManualServer = originalAdd;
  marketplace.updateConfig = originalUpdate;
  marketplace.getInstalledServers = originalGetInstalled;
  marketplace.getInstalledServerDetail = originalGetInstalledDetail;
});

beforeEach(() => {
  calls.add = [];
  calls.update = [];
  addBehavior = async () => {};
  updateBehavior = async () => {};
});

type HandlerFn = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ...rest: string[]
) => Promise<void>;

const handlers =
  (await import('../../src/infrastructure/http/handlers/mcp-marketplace-handlers')) as unknown as Record<
    string,
    HandlerFn | undefined
  >;
const handleMCPAddServer = handlers.handleMCPAddServer as HandlerFn;
const handleMCPUpdateServerConfig =
  handlers.handleMCPUpdateServerConfig as HandlerFn;
const handleMCPInstalledServers =
  handlers.handleMCPInstalledServers as HandlerFn;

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

describe('MCP 手动配置 handler（#130）', () => {
  test('MCP 配置写路由纳入管理面判定', () => {
    expect(isAdminWriteRoute('POST', '/v1/mcp/servers')).toBe(true);
    expect(requiresAdminApi('PUT', '/v1/mcp/servers/owner%2Frepo/config')).toBe(
      true
    );
  });

  test('已安装列表投影 transport 字段（http/stdio）', async () => {
    marketplace.getInstalledServers = (() => [
      {
        name: 'h',
        title: 'H',
        installedFrom: 'third_party',
        installedAt: 1,
        updatedAt: 1,
        version: 'manual',
        enabled: true,
        autoUpdate: false,
        config: {
          name: 'h',
          type: 'http',
          url: 'https://example.com/mcp',
          command: '',
          args: [],
          env: {},
        },
      },
      {
        name: 's',
        title: 'S',
        installedFrom: 'official',
        installedAt: 1,
        updatedAt: 1,
        version: 'latest',
        enabled: true,
        autoUpdate: false,
        config: { name: 's', command: 'npx', args: ['-y', 'pkg'], env: {} },
      },
    ]) as typeof marketplace.getInstalledServers;
    marketplace.getInstalledServerDetail = (() => ({
      metadata: undefined,
      config: undefined,
      connected: false,
    })) as typeof marketplace.getInstalledServerDetail;

    const { res, read } = makeRes();
    await handleMCPInstalledServers(makeReq('GET'), res);
    const body = read().body as unknown as Array<{
      name: string;
      transport: string;
    }>;
    expect(body.find((item) => item.name === 'h')?.transport).toBe('http');
    expect(body.find((item) => item.name === 's')?.transport).toBe('stdio');
  });

  test('POST /v1/mcp/servers 新增 http 服务器并透传元数据', async () => {
    const { res, read } = makeRes();
    await handleMCPAddServer(
      makeReq('POST', {
        name: 'manual-http',
        title: '手动 HTTP',
        description: '远程 MCP',
        transport: 'http',
        url: 'https://example.com/mcp',
        headers: { Authorization: 'Bearer x' },
      }),
      res
    );
    expect(read().status).toBe(200);
    expect(read().body).toEqual(
      expect.objectContaining({ success: true, serverId: 'manual-http' })
    );
    expect(calls.add).toHaveLength(1);
    expect(calls.add[0]?.name).toBe('manual-http');
    expect(calls.add[0]?.config).toEqual({
      name: 'manual-http',
      type: 'http',
      url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer x' },
      command: '',
      args: [],
      env: {},
    });
    expect(calls.add[0]?.meta).toEqual({
      title: '手动 HTTP',
      description: '远程 MCP',
    });
  });

  test('POST 参数校验：缺 url/非法 transport/重复安装返回 4xx', async () => {
    let { res, read } = makeRes();
    await handleMCPAddServer(
      makeReq('POST', { name: 'x', transport: 'http', url: '' }),
      res
    );
    expect(read().status).toBe(400);
    expect(calls.add).toEqual([]);

    ({ res, read } = makeRes());
    await handleMCPAddServer(
      makeReq('POST', { name: 'x', transport: 'stdio', command: '' }),
      res
    );
    expect(read().status).toBe(400);

    addBehavior = async () => {
      throw new Error('MCP 服务器 "dup" 已安装');
    };
    ({ res, read } = makeRes());
    await handleMCPAddServer(
      makeReq('POST', {
        name: 'dup',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'pkg'],
      }),
      res
    );
    expect(read().status).toBe(409);
  });

  test('PUT /v1/mcp/servers/:id/config 解码 id 并更新配置', async () => {
    const { res, read } = makeRes();
    await handleMCPUpdateServerConfig(
      makeReq('PUT', {
        title: '解码服务',
        description: '更新描述',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'pkg'],
        env: { A: '1' },
      }),
      res,
      'owner%2Frepo'
    );
    expect(read().status).toBe(200);
    expect(calls.update).toHaveLength(1);
    expect(calls.update[0]?.name).toBe('owner/repo');
    expect(calls.update[0]?.config).toEqual(
      expect.objectContaining({
        type: 'stdio',
        command: 'npx',
        args: ['-y', 'pkg'],
        env: { A: '1' },
      })
    );
    expect(calls.update[0]?.meta).toEqual({
      title: '解码服务',
      description: '更新描述',
    });
  });

  test('PUT 未安装返回 404，非法编码返回 400', async () => {
    updateBehavior = async () => {
      throw new Error('服务器 "missing" 未安装');
    };
    let { res, read } = makeRes();
    await handleMCPUpdateServerConfig(
      makeReq('PUT', { transport: 'stdio', command: 'npx' }),
      res,
      'missing'
    );
    expect(read().status).toBe(404);

    ({ res, read } = makeRes());
    await handleMCPUpdateServerConfig(
      makeReq('PUT', { transport: 'stdio', command: 'npx' }),
      res,
      '%E0%A4%A'
    );
    expect(read().status).toBe(400);
  });
});
