import { afterEach, describe, expect, it } from 'bun:test';

import { getBuiltinToolLoaders } from '../../src/tools/utils/ToolManagerUtils';

const keys = [
  'LIRI_NOTEBOOK_MCP_COMMAND',
  'LIRI_NOTEBOOK_MCP_AUTOSTART',
  'LIRI_EVALS_MCP_COMMAND',
  'LIRI_EVALS_MCP_AUTOSTART',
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

describe('workbench MCP loader integration', () => {
  it('配置 notebook/evals MCP 后会向内置 loader 追加 9 个 lazy proxy 工具', () => {
    for (const key of keys) {
      previous.set(key, process.env[key]);
      delete process.env[key];
    }
    const baseline = getBuiltinToolLoaders().length;
    process.env['LIRI_NOTEBOOK_MCP_AUTOSTART'] = 'true';
    process.env['LIRI_EVALS_MCP_AUTOSTART'] = 'true';
    const loaders = getBuiltinToolLoaders();
    expect(loaders.length).toBe(baseline + 9);
    const dummyFactory = {
      create: () => {
        throw new Error('skip non-proxy loader');
      },
    } as never;
    const appended = loaders
      .map((loader) => loader(dummyFactory))
      .filter((tool): tool is NonNullable<typeof tool> => tool !== null);
    expect(appended.map((tool) => tool.name)).toEqual([
      'notebook_read',
      'notebook_write_cell',
      'notebook_convert',
      'notebook_validate',
      'eval_list_suites',
      'eval_validate_suite',
      'eval_report',
      'eval_ablation_plan',
      'eval_run_suite',
    ]);
  });
});
