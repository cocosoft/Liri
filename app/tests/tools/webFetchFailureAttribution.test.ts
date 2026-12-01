// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * web_fetch 失败归因（INV-EC-O2）
 *
 * 2026-12-01（真机 `session_mx4lomxned55844377`）：抓 `.invalid` 域名时文本正确
 * （"网络通道不可达（ECONNRESET…）"），但 `tool/result.isError=false`、`failureKind` 空、
 * `toolResultState=success`。根因是所有失败出口都只回文本（`createToolResult(text,{newMessages})`），
 * 而三态判定只认 `error` 字段 ⇒ 失败被记成功。
 *
 * 本用例锁：每个失败出口都带 `status:'failure'` + `error` + 分类；成功路径不被误标。
 * 不发真实网络请求（fetch 全部注入）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { WebFetchTool } from '@openliri/tool-web/WebFetchTool/WebFetchTool';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract';

/** 工具只读可选字段（toolUseId / abortController / options），空对象即可 */
const ctx = {} as unknown as ToolUseContext;
/** 公网字面量 IP：绕过 DNS 解析，且不落 SSRF 的私网/回环段 */
const PUBLIC_IP_URL = 'http://93.184.216.34/page';
const originalFetch = globalThis.fetch;
afterAll(() => {
  globalThis.fetch = originalFetch;
});

function stubFetch(impl: typeof fetch): void {
  globalThis.fetch = impl;
}

describe('WebFetchTool 失败归因（INV-EC-O2）', () => {
  it('url 缺失 / 非法 ⇒ FAILURE + tool_error', async () => {
    const tool = new WebFetchTool();
    for (const input of [{}, { url: 'not-a-url' }]) {
      const result = await tool.execute(input, ctx);
      expect(result.status).toBe('failure');
      expect(result.failureKind).toBe('tool_error');
      expect(String(result.error)).toBeTruthy();
    }
  });

  it('SSRF 拦截 ⇒ FAILURE + safety_blocked（保留机器可读 reason 码）', async () => {
    const result = await new WebFetchTool().execute(
      { url: 'http://127.0.0.1:1/secret' },
      ctx
    );
    expect(result.status).toBe('failure');
    expect(result.failureKind).toBe('safety_blocked');
    expect(result.metadata).toMatchObject({ reason: 'ssrf_blocked' });
  });

  it('HTTP 404 ⇒ FAILURE + tool_error，文案含状态码', async () => {
    stubFetch(
      (async () =>
        new Response('not found', {
          status: 404,
          statusText: 'Not Found',
        })) as unknown as typeof fetch
    );

    const result = await new WebFetchTool().execute(
      { url: PUBLIC_IP_URL },
      ctx
    );
    expect(result.status).toBe('failure');
    expect(result.failureKind).toBe('tool_error');
    expect(String(result.data)).toContain('404');
  });

  it('网络通道不可达 ⇒ FAILURE + env_unavailable', async () => {
    stubFetch((async () => {
      const error = Object.assign(new Error('socket hang up'), {
        code: 'ECONNRESET',
      });
      throw error;
    }) as unknown as typeof fetch);

    const result = await new WebFetchTool().execute(
      { url: PUBLIC_IP_URL },
      ctx
    );
    expect(result.status).toBe('failure');
    expect(result.failureKind).toBe('env_unavailable');
    expect(String(result.data)).toContain('网络通道不可达');
  });

  it('用户取消 ⇒ FAILURE + aborted；成功路径不置失败', async () => {
    const controller = new AbortController();
    controller.abort();
    stubFetch((async () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    }) as unknown as typeof fetch);

    const canceled = await new WebFetchTool().execute({ url: PUBLIC_IP_URL }, {
      abortController: controller,
    } as unknown as ToolUseContext);
    expect(canceled.status).toBe('failure');
    expect(canceled.failureKind).toBe('aborted');

    stubFetch(
      (async () =>
        new Response('hello', {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        })) as unknown as typeof fetch
    );
    const ok = await new WebFetchTool().execute({ url: PUBLIC_IP_URL }, ctx);
    expect(ok.status).toBeUndefined();
    expect(ok.error).toBeUndefined();
    expect(ok.failureKind).toBeUndefined();
  });
});
