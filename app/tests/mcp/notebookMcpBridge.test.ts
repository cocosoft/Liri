import { afterEach, describe, expect, it } from 'bun:test';

import {
  createNotebookMcpProxyTools,
  isNotebookMcpConfigured,
  tryLoadNotebookMcpTools,
} from '../../src/tools/packs/notebookMcpBridge';

const keys = [
  'LIRI_NOTEBOOK_MCP_COMMAND',
  'LIRI_NOTEBOOK_MCP_AUTOSTART',
] as const;
const previous = new Map<string, string | undefined>();
afterEach(() => {
  for (const key of keys) {
    const value = previous.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  previous.clear();
});

describe('notebook-mcp 桥接（B2）', () => {
  it('未配置 env 时返回 null（宿主继续使用内置 notebook fallback）', async () => {
    for (const key of keys) {
      previous.set(key, process.env[key]);
      delete process.env[key];
    }
    expect(await tryLoadNotebookMcpTools()).toBeNull();
    expect(isNotebookMcpConfigured()).toBe(false);
  });

  it('提供 4 个 lazy MCP proxy 工具，未连接时返回 env_unavailable', async () => {
    for (const key of keys) {
      previous.set(key, process.env[key]);
      delete process.env[key];
    }
    const tools = createNotebookMcpProxyTools();
    expect(tools.map((tool) => tool.name)).toEqual([
      'notebook_read',
      'notebook_write_cell',
      'notebook_convert',
      'notebook_validate',
    ]);
    for (const tool of tools) {
      expect(tool.getInfo().outputJsonSchema).toBeTruthy();
    }
    const result = (await tools[0]!.execute(
      { path: 'a.ipynb' },
      {} as never
    )) as {
      success?: boolean;
      failureKind?: string;
    };
    expect(result.success).toBe(false);
    expect(result.failureKind).toBe('env_unavailable');
  });
});
