/**
 * MCP 切换不存在服务器与验证刷新回归（#152）
 */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type http from 'node:http';
import { setUserDataDirOverride } from '@openliri/infra/environment';
import { mcpSystem } from '@openliri/mcp';
import type { MCPMarketplace as MCPMarketplaceType } from '@openliri/mcp/marketplace/MCPMarketplace';

let root: string;
let createMarketplace: () => MCPMarketplaceType;

const marketplace = mcpSystem.marketplace as unknown as Record<string, unknown>;
const originalToggle = marketplace.toggleServer;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'liri-mcp-toggle-'));
  setUserDataDirOverride(root);
  const { MCPMarketplace } =
    await import('@openliri/mcp/marketplace/MCPMarketplace');
  createMarketplace = () => new MCPMarketplace();
});
afterEach(() => {
  marketplace.toggleServer = originalToggle;
  setUserDataDirOverride(null);
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // 清理失败不影响断言
  }
});
afterAll(() => {
  marketplace.toggleServer = originalToggle;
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
const handleMCPToggleServer = handlers.handleMCPToggleServer as HandlerFn;

function makeReq(body: unknown): http.IncomingMessage {
  const bodyJson = JSON.stringify(body);
  return {
    method: 'POST',
    url: '/',
    headers: {},
    on(event: string, cb: (chunk?: unknown) => void) {
      if (event === 'data') cb(Buffer.from(bodyJson));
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

describe('MCP toggleServer 存在性（#152）', () => {
  test('未安装服务器 toggle 抛错', async () => {
    const marketplaceInstance = createMarketplace();
    await expect(
      marketplaceInstance.toggleServer('missing-srv', true)
    ).rejects.toThrow('未安装');
  });

  test('handler 将未安装错误映射为 404', async () => {
    marketplace.toggleServer = async () => {
      throw new Error('服务器 "missing" 未安装');
    };
    const { res, read } = makeRes();
    await handleMCPToggleServer(makeReq({ enabled: true }), res, 'missing');
    expect(read().status).toBe(404);
  });
});
