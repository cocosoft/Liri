import { describe, expect, it } from 'bun:test';

import { ToolDefinitionAdapter } from '../../src/tools/utils/ToolDefinitionAdapter';

function makeAdapter(executionResult: unknown): ToolDefinitionAdapter {
  return new ToolDefinitionAdapter(
    { name: 'out_tool', description: 'out' },
    async () => executionResult as never
  );
}

describe('ToolDefinitionAdapter 输出映射', () => {
  it('对象/数组输出保留在 data 并序列化为 JSON 文本', async () => {
    const expected = { a: 1, b: [2, 3] };
    const adapter = makeAdapter({ success: true, output: expected });

    const result = await adapter.execute({}, {} as never);

    expect(result.data).toEqual(expected);
    expect(result.output).toBe(JSON.stringify(expected));
    expect(JSON.parse(result.output as string)).toEqual(expected);
  });

  it('字符串输出 data/output 均为原字符串', async () => {
    const adapter = makeAdapter({ success: true, output: 'hello' });

    const result = await adapter.execute({}, {} as never);

    expect(result.data).toBe('hello');
    expect(result.output).toBe('hello');
  });

  it('undefined 输出保持 undefined', async () => {
    const adapter = makeAdapter({ success: true });

    const result = await adapter.execute({}, {} as never);

    expect(result.data).toBeUndefined();
    expect(result.output).toBeUndefined();
  });

  it('失败结果保留 error/failureKind 且输出对象正确映射', async () => {
    const expected = { reason: 'bad' };
    const adapter = makeAdapter({
      success: false,
      output: expected,
      error: 'bad',
      failureKind: 'tool_error',
    });

    const result = await adapter.execute({}, {} as never);

    expect(result.success).toBe(false);
    expect(result.error).toBe('bad');
    expect(result.failureKind).toBe('tool_error');
    expect(result.data).toEqual(expected);
    expect(result.output).toBe(JSON.stringify(expected));
  });
});
