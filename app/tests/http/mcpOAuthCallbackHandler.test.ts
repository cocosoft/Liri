/**
 * MCP OAuth 回调基址与错误脱敏回归（issue #642）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_HTTP_PORT,
  LOCAL_HTTP_HOST,
  LOCAL_SERVICE_HOST,
} from '@openliri/kernel';
import {
  handleMCPOAuthCallback,
  resolveMcpOAuthCallbackBase,
} from '../../src/infrastructure/http/handlers/mcp-oauth-handler.js';

function fakeReq(
  url: string,
  headers: Record<string, string>
): http.IncomingMessage {
  return { url, headers } as unknown as http.IncomingMessage;
}

function fakeRes() {
  const out = { status: 0, body: '' };
  const res = {
    writeHead: (code: number) => {
      out.status = code;
      return res;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
  } as unknown as http.ServerResponse;
  return {
    res,
    read: () => ({
      status: out.status,
      body: out.body ? JSON.parse(out.body) : {},
    }),
  };
}

let root: string;
let originalConfigPath: string | undefined;

beforeEach(() => {
  originalConfigPath = process.env['MCP_CONFIG_PATH'];
  root = mkdtempSync(join(tmpdir(), 'liri-mcp-oauth-handler-'));
});

afterEach(() => {
  if (originalConfigPath === undefined) delete process.env['MCP_CONFIG_PATH'];
  else process.env['MCP_CONFIG_PATH'] = originalConfigPath;
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // 忽略清理失败
  }
});

describe('MCP OAuth 回调基址与错误脱敏（issue #642）', () => {
  it('resolveMcpOAuthCallbackBase 使用 Host 与 forwarded-proto，无 Host 回退默认端口', () => {
    const parsed = new URL(
      'http://api.example.com:8443/v1/mcp/oauth/callback'
    );
    expect(
      resolveMcpOAuthCallbackBase(
        fakeReq('/v1/mcp/oauth/callback', {
          host: 'api.example.com:8443',
          'x-forwarded-proto': 'https, http',
        }),
        parsed
      )
    ).toBe('https://api.example.com:8443');

    expect(
      resolveMcpOAuthCallbackBase(
        fakeReq('/v1/mcp/oauth/callback', { host: '127.0.0.1:3000' }),
        new URL('http://127.0.0.1:3000/v1/mcp/oauth/callback')
      )
    ).toBe('http://127.0.0.1:3000');

    expect(
      resolveMcpOAuthCallbackBase(
        fakeReq('/v1/mcp/oauth/callback', {}),
        new URL('/v1/mcp/oauth/callback', `http://${LOCAL_SERVICE_HOST}`)
      )
    ).toBe(`http://${LOCAL_HTTP_HOST}:${DEFAULT_HTTP_PORT}`);
  });

  it('回调处理异常时返回脱敏 500 消息', async () => {
    const badConfig = join(root, 'bad-mcp.json');
    writeFileSync(
      badConfig,
      JSON.stringify({
        mcpServers: {
          srv: {
            url: 'https://provider.test',
            oauth: { clientId: 'cid' },
          },
        },
      })
    );
    process.env['MCP_CONFIG_PATH'] = badConfig;

    const { res, read } = fakeRes();
    await handleMCPOAuthCallback(
      fakeReq('/v1/mcp/oauth/callback?server=srv&code=c&state=st', {
        host: '127.0.0.1:3000',
      }),
      res
    );
    const result = read();
    expect(result.status).toBe(500);
    expect(result.body).toEqual({
      error: { message: 'MCP OAuth callback failed' },
    });
    expect(JSON.stringify(result.body)).not.toContain('state');
  });
});
