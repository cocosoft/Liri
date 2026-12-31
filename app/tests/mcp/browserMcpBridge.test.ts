import { afterEach, describe, expect, it } from 'bun:test';

import { tryLoadBrowserMcpTools } from '../../src/tools/packs/browserMcpBridge';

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
});
