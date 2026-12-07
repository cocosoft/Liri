/**
 * P0（2026-12-07）：http_probe 工具。
 *
 * 锁三件事：
 * ① 默认只允许回环；显式 allowlist 可收紧到 host:port；
 * ② 真实本地 HTTP 服务探测（GET / POST / 重定向）；
 * ③ 非 allowlist 目标 fail-closed（safety_blocked）。
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import {
  HttpProbeTool,
  HTTP_PROBE_ALLOWLIST_ENV,
  isHttpProbeTargetAllowed,
  parseHttpProbeAllowlist,
} from '@openliri/tool-web';
import type { ToolUseContext } from '../../src/tools/types/ToolUseContext';

const ORIGINAL_ALLOWLIST = process.env[HTTP_PROBE_ALLOWLIST_ENV];

function context(): ToolUseContext {
  return {
    sessionId: 'http-probe-test',
    toolUseId: 'http-probe-1',
    abortController: new AbortController(),
  } as unknown as ToolUseContext;
}

describe('http_probe allowlist（纯函数）', () => {
  afterEach(() => {
    if (ORIGINAL_ALLOWLIST === undefined)
      delete process.env[HTTP_PROBE_ALLOWLIST_ENV];
    else process.env[HTTP_PROBE_ALLOWLIST_ENV] = ORIGINAL_ALLOWLIST;
  });

  it('默认只允许回环（含任意端口）', () => {
    const allow = parseHttpProbeAllowlist(undefined);
    expect(
      isHttpProbeTargetAllowed('http://127.0.0.1:18990/v1/tools', allow).allowed
    ).toBe(true);
    expect(
      isHttpProbeTargetAllowed('http://localhost:3000/', allow).allowed
    ).toBe(true);
    expect(isHttpProbeTargetAllowed('http://[::1]:5173/', allow).allowed).toBe(
      true
    );
    expect(
      isHttpProbeTargetAllowed('https://example.com/', allow).allowed
    ).toBe(false);
  });

  it('显式 allowlist 可收紧到 host:port', () => {
    const allow = parseHttpProbeAllowlist('127.0.0.1:3000, dev.local:8080');
    expect(
      isHttpProbeTargetAllowed('http://127.0.0.1:3000/x', allow).allowed
    ).toBe(true);
    expect(
      isHttpProbeTargetAllowed('http://127.0.0.1:3001/x', allow).allowed
    ).toBe(false);
    expect(
      isHttpProbeTargetAllowed('http://dev.local:8080/x', allow).allowed
    ).toBe(true);
    expect(
      isHttpProbeTargetAllowed('http://localhost:3000/x', allow).allowed
    ).toBe(false);
  });

  it('拒绝非 http(s) / URL 内嵌凭据', () => {
    expect(isHttpProbeTargetAllowed('file:///C:/Windows/win.ini').allowed).toBe(
      false
    );
    expect(
      isHttpProbeTargetAllowed('http://user:pass@127.0.0.1:3000/').allowed
    ).toBe(false);
  });
});

interface LocalServer {
  port: number;
  stop(): void;
}

describe('http_probe 真机本地服务', () => {
  let server: LocalServer;
  let baseUrl = '';

  beforeAll(() => {
    const bun = Bun as unknown as {
      serve(options: {
        port: number;
        hostname: string;
        fetch: (req: Request) => Promise<Response> | Response;
      }): LocalServer;
    };
    server = bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (req: Request) => {
        const url = new URL(req.url);
        if (url.pathname === '/redirect') {
          return Response.redirect(`${baseUrl}/final`, 302);
        }
        if (url.pathname === '/final') {
          return new Response('final-ok', { status: 200 });
        }
        if (url.pathname === '/echo') {
          return new Response(await req.text(), { status: 200 });
        }
        return new Response('probe-ok', {
          status: 200,
          headers: { 'x-probe': 'yes' },
        });
      },
    });
    baseUrl = `http://127.0.0.1:${server.port}`;
    process.env[HTTP_PROBE_ALLOWLIST_ENV] = `127.0.0.1:${server.port}`;
  });

  afterAll(() => {
    server.stop();
    if (ORIGINAL_ALLOWLIST === undefined)
      delete process.env[HTTP_PROBE_ALLOWLIST_ENV];
    else process.env[HTTP_PROBE_ALLOWLIST_ENV] = ORIGINAL_ALLOWLIST;
  });

  it('GET 回环服务 ⇒ 状态/头/正文', async () => {
    const result = await new HttpProbeTool().execute(
      { url: `${baseUrl}/health`, timeout: 5000 },
      context()
    );
    expect(result.success).not.toBe(false);
    const data = result.data as {
      status: number;
      body: string;
      headers: Record<string, string>;
    };
    expect(data.status).toBe(200);
    expect(data.body).toContain('probe-ok');
    expect(data.headers['x-probe']).toBe('yes');
  });

  it('POST 回显请求体', async () => {
    const result = await new HttpProbeTool().execute(
      {
        url: `${baseUrl}/echo`,
        method: 'POST',
        body: 'hello-probe',
        timeout: 5000,
      },
      context()
    );
    expect(result.success).not.toBe(false);
    expect((result.data as { body: string }).body).toBe('hello-probe');
  });

  it('重定向逐跳校验并返回 finalUrl', async () => {
    const result = await new HttpProbeTool().execute(
      { url: `${baseUrl}/redirect`, timeout: 5000 },
      context()
    );
    expect(result.success).not.toBe(false);
    const data = result.data as { finalUrl: string; body: string };
    expect(data.finalUrl).toBe(`${baseUrl}/final`);
    expect(data.body).toContain('final-ok');
  });

  it('非 allowlist 目标 ⇒ safety_blocked（fail-closed）', async () => {
    const result = await new HttpProbeTool().execute(
      { url: 'https://example.com/', timeout: 5000 },
      context()
    );
    expect(result.failureKind).toBe('safety_blocked');
    expect(String(result.error)).toContain('不在 http_probe allowlist');
  });
});
