import { afterEach, describe, expect, it } from 'bun:test';

import { tryLoadEvalsMcpTools } from '../../src/tools/packs/evalsMcpBridge';

const keys = ['LIRI_EVALS_MCP_COMMAND', 'LIRI_EVALS_MCP_AUTOSTART'] as const;
const previous = new Map<string, string | undefined>();
afterEach(() => {
  for (const key of keys) {
    const value = previous.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  previous.clear();
});

describe('evals-mcp 桥接（B3）', () => {
  it('未配置 env 时返回 null（宿主保留评测降级路径）', async () => {
    for (const key of keys) {
      previous.set(key, process.env[key]);
      delete process.env[key];
    }
    expect(await tryLoadEvalsMcpTools()).toBeNull();
  });
});
