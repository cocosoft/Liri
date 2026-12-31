import { afterEach, describe, expect, it } from 'bun:test';

import {
  tryLoadBrowserMcpTools,
  wrapBrowserToolWithMcpFallback,
} from '../../src/tools/packs/browserMcpBridge';

const envKeys = [
  'LIRI_BROWSER_MCP_COMMAND',
  'LIRI_BROWSER_MCP_AUTOSTART',
] as const;
const previous = new Map<string, string | undefined>();

afterEach(() => {
  for (const key of envKeys) {
    const value = previous.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  previous.clear();
});

describe('browser-mcp 桥接（B1）', () => {
  it('未配置 env 时返回 null（宿主继续使用内置 tool-browser fallback）', async () => {
    for (const key of envKeys) {
      previous.set(key, process.env[key]);
      delete process.env[key];
    }
    expect(await tryLoadBrowserMcpTools()).toBeNull();
  });

  it('未配置 MCP 时代理回退内置 browser 工具执行', async () => {
    for (const key of envKeys) {
      previous.set(key, process.env[key]);
      delete process.env[key];
    }
    const calls: unknown[][] = [];
    const builtin = {
      name: 'browser',
      execute: async (...args: unknown[]) => {
        calls.push(args);
        return { status: 'success', data: { ok: true } };
      },
    } as never;
    const wrapped = wrapBrowserToolWithMcpFallback(builtin);
    expect(wrapped.name).toBe('browser');
    const result = await wrapped.execute({ action: 'get_tabs' }, {} as never);
    expect((result as { data?: { ok?: boolean } }).data?.ok).toBe(true);
    expect(calls.length).toBe(1);
  });
});
