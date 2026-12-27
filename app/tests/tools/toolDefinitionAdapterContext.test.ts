import { describe, expect, it } from 'bun:test';

import { ToolDefinitionAdapter } from '../../src/tools/utils/ToolDefinitionAdapter';
import type { ToolExecutionContext } from '@openliri/infra/utils/toolContract/ToolTypes';

function makeAdapter(captured: { value?: ToolExecutionContext }) {
  return new ToolDefinitionAdapter(
    {
      name: 'ctx_tool',
      description: 'ctx',
      config: { mode: 'fast' },
    },
    async (ctx) => {
      captured.value = ctx;
      return { success: true, output: 'ok' } as never;
    }
  );
}

describe('ToolDefinitionAdapter 上下文透传', () => {
  it('从 ToolUseContext 映射 cwd/sessionId/userId/environment', async () => {
    const captured: { value?: ToolExecutionContext } = {};
    const adapter = makeAdapter(captured);

    await adapter.execute({ x: 1 }, {
      options: {
        cwd: '/tmp/session-workspace',
        environment: { FOO: 'bar' },
      },
      sessionId: 'sess-42',
      policyContext: { userId: 'u-7' },
    } as never);

    expect(captured.value?.workingDirectory).toBe('/tmp/session-workspace');
    expect(captured.value?.sessionId).toBe('sess-42');
    expect(captured.value?.userId).toBe('u-7');
    expect(captured.value?.environment).toEqual({ FOO: 'bar' });
    expect(captured.value?.parameters).toEqual({ x: 1 });
    expect(captured.value?.config).toEqual({ mode: 'fast' });
  });

  it('context 字段缺失时回退现有默认值', async () => {
    const captured: { value?: ToolExecutionContext } = {};
    const adapter = makeAdapter(captured);

    await adapter.execute({}, { options: {} } as never);

    expect(captured.value?.workingDirectory).toBe(process.cwd());
    expect(captured.value?.sessionId).toBe('default');
    expect(captured.value?.userId).toBe('');
    expect(captured.value?.environment).toEqual({});
  });
});
