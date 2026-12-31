import { afterEach, describe, expect, it } from 'bun:test';

import {
  createEvalsMcpProxyTools,
  isEvalsMcpConfigured,
  tryLoadEvalsMcpTools,
} from '../../src/tools/packs/evalsMcpBridge';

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
    expect(isEvalsMcpConfigured()).toBe(false);
  });

  it('提供 4 个只读 lazy proxy 工具，未连接时返回 env_unavailable', async () => {
    for (const key of keys) {
      previous.set(key, process.env[key]);
      delete process.env[key];
    }
    const tools = createEvalsMcpProxyTools();
    expect(tools.map((tool) => tool.name)).toEqual([
      'eval_list_suites',
      'eval_validate_suite',
      'eval_report',
      'eval_ablation_plan',
      'eval_run_suite',
    ]);
    for (const tool of tools) {
      expect(tool.getInfo().outputJsonSchema).toBeTruthy();
      expect(tool.isReadOnly()).toBe(tool.name !== 'eval_run_suite');
    }
    const result = (await tools[1]!.execute(
      { path: 'evals/demo.json' },
      {} as never
    )) as { success?: boolean; failureKind?: string };
    expect(result.success).toBe(false);
    expect(result.failureKind).toBe('env_unavailable');
  });
});
