/**
 * T6/T4：office-media MCP 可部署 Streamable HTTP 传输层冒烟。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { startOfficeHttpMcpServer } from '@openliri/office-mcp/httpServer';
import { startMediaHttpMcpServer } from '@openliri/media-mcp/httpServer';

const tempDirs: string[] = [];
const previousEnv = new Map<string, string | undefined>();

function saveEnv(key: string): void {
  if (!previousEnv.has(key)) previousEnv.set(key, process.env[key]);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const [key, value] of previousEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  previousEnv.clear();
});

function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-mcp-http-'));
  tempDirs.push(dir);
  return dir;
}

async function connect(url: string, token?: string) {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: token
      ? { headers: { Authorization: `Bearer ${token}` } }
      : undefined,
  });
  const client = new Client({ name: 'liri-mcp-http-test', version: '1.0.0' });
  await client.connect(transport);
  return { client, transport };
}

describe('MCP Streamable HTTP（office/media）', () => {
  it('office HTTP MCP 需要鉴权并可 listTools，healthz 可探测', async () => {
    for (const key of [
      'MCP_HTTP_AUTH_TOKEN',
      'MCP_HTTP_ALLOW_INSECURE',
      'OFFICE_MCP_HTTP_PORT',
    ]) {
      saveEnv(key);
      delete process.env[key];
    }
    const handle = await startOfficeHttpMcpServer({
      host: '127.0.0.1',
      port: 0,
      authToken: 'test-token',
      workspaceRoot: makeWorkspace(),
    });
    try {
      expect(handle.url.endsWith('/mcp')).toBe(true);
      const unauthorized = await fetch(handle.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      expect(unauthorized.status).toBe(401);
      const health = await fetch(`${handle.origin}/healthz`);
      expect(health.status).toBe(200);
      const healthBody = (await health.json()) as { ok?: boolean };
      expect(healthBody.ok).toBe(true);

      const { client, transport } = await connect(handle.url, 'test-token');
      try {
        const tools = await client.listTools();
        expect(tools.tools.some((tool) => tool.name === 'doc_generate')).toBe(
          true
        );
        expect(
          tools.tools.some((tool) => tool.name === 'media_pdf_extract')
        ).toBe(true);
      } finally {
        await client.close();
        await transport.close();
      }
    } finally {
      await handle.close();
    }
  });

  it('media HTTP MCP 绑定指定子域（audio）并返回对应工具', async () => {
    const handle = await startMediaHttpMcpServer({
      host: '127.0.0.1',
      port: 0,
      authToken: 'media-token',
      domain: 'audio',
      workspaceRoot: makeWorkspace(),
    });
    try {
      const { client, transport } = await connect(handle.url, 'media-token');
      try {
        const tools = await client.listTools();
        const names = tools.tools.map((tool) => tool.name);
        expect(names).toContain('tts');
        expect(names).not.toContain('image_generate');
      } finally {
        await client.close();
        await transport.close();
      }
    } finally {
      await handle.close();
    }
  });

  it('非 loopback 主机未配置 token 时拒绝启动（fail-closed）', async () => {
    saveEnv('MCP_HTTP_AUTH_TOKEN');
    saveEnv('MCP_HTTP_ALLOW_INSECURE');
    delete process.env['MCP_HTTP_AUTH_TOKEN'];
    delete process.env['MCP_HTTP_ALLOW_INSECURE'];
    await expect(
      startOfficeHttpMcpServer({
        host: '0.0.0.0',
        port: 0,
        workspaceRoot: makeWorkspace(),
      })
    ).rejects.toThrow(/MCP_HTTP_AUTH_TOKEN|ALLOW_INSECURE/);
  });
});
