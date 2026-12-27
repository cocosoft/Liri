import { describe, expect, it } from 'bun:test';

import { ToolRegistry } from '@modules/tool/ToolRegistry';

const ctx = {
  sessionId: 'registry-validation-session',
  policyContext: {
    sessionId: 'registry-validation-session',
    userRole: 'owner',
  },
} as never;

function makeCustomTool(
  name: string,
  validateInput?: () => never | { result: true }
) {
  let executed = 0;
  const tool = {
    name,
    params: [],
    isEnabled: () => true,
    isReadOnly: () => true,
    isDestructive: () => false,
    getInfo: () => ({
      name,
      description: '',
      params: [],
      enabled: true,
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
    }),
    validateInput,
    execute: async () => {
      executed += 1;
      return { success: true, data: 'ok', metadata: {} };
    },
  } as never;
  return { tool, getExecuted: () => executed };
}

describe('ToolRegistry.executeTool 调用 validateInput', () => {
  it('定义式工具非法 options 输入被拒绝且不执行', async () => {
    const registry = new ToolRegistry();
    let calls = 0;
    registry.registerDefinition(
      {
        name: 'validated_def',
        description: 'def',
        parameters: [
          {
            name: 'mode',
            type: 'string',
            description: '',
            options: ['a', 'b'],
          },
        ],
      },
      async () => {
        calls += 1;
        return { success: true, output: 'ok' } as never;
      }
    );

    const invalid = await registry.executeTool(
      { toolName: 'validated_def', input: { mode: 'c' } },
      ctx
    );
    expect(invalid.success).toBe(false);
    expect(invalid.error).toContain('Invalid value for parameter mode');
    expect(calls).toBe(0);

    const valid = await registry.executeTool(
      { toolName: 'validated_def', input: { mode: 'a' } },
      ctx
    );
    expect(valid.success).not.toBe(false);
    expect(calls).toBe(1);
  });

  it('自定义 validateInput 返回 false 时拒绝且不执行', async () => {
    const registry = new ToolRegistry();
    const { tool, getExecuted } = makeCustomTool('custom_invalid', (() => ({
      result: false,
      message: 'custom invalid',
    })) as never);
    registry.registerTool(tool);

    const result = await registry.executeTool(
      { toolName: 'custom_invalid', input: {} },
      ctx
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('custom invalid');
    expect(result.failureKind).toBe('tool_error');
    expect(getExecuted()).toBe(0);
  });

  it('validateInput 抛错时拒绝且不执行', async () => {
    const registry = new ToolRegistry();
    const { tool, getExecuted } = makeCustomTool('custom_throw', (() => {
      throw new Error('validator boom');
    }) as never);
    registry.registerTool(tool);

    const result = await registry.executeTool(
      { toolName: 'custom_throw', input: {} },
      ctx
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('validator boom');
    expect(getExecuted()).toBe(0);
  });

  it('无 validateInput 的正常工具仍可执行', async () => {
    const registry = new ToolRegistry();
    const { tool, getExecuted } = makeCustomTool('plain_tool');
    registry.registerTool(tool);

    const result = await registry.executeTool(
      { toolName: 'plain_tool', input: {} },
      ctx
    );
    expect(result.success).not.toBe(false);
    expect(getExecuted()).toBe(1);
  });
});
