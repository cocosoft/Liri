import { describe, expect, it } from 'bun:test';

import { ToolRegistry } from '@modules/tool/ToolRegistry';
import type { ToolParam } from '@openliri/infra/utils/toolContract/Tool';

function registerFakeTool(
  registry: ToolRegistry,
  name: string,
  params: ToolParam[]
): void {
  registry.registerTool({
    name,
    description: '',
    params,
    getInfo: () => ({
      name,
      description: '',
      params,
      enabled: true,
      readOnly: false,
      destructive: false,
      concurrencySafe: false,
    }),
    isEnabled: () => true,
    isReadOnly: () => false,
    isConcurrencySafe: () => false,
  } as never);
}

describe('ToolRegistry.getToolSchemas 参数长度约束透传', () => {
  it('字符串参数的 minLength/maxLength 输出到 schema', () => {
    const registry = new ToolRegistry();
    registerFakeTool(registry, 'string_len_tool', [
      {
        name: 'text',
        type: 'string',
        description: '',
        required: false,
        minLength: 2,
        maxLength: 4,
      },
    ]);

    const schema = registry
      .getToolSchemas()
      .find((s) => s.name === 'string_len_tool');
    const prop = schema?.input_schema.properties.text as Record<
      string,
      unknown
    >;
    expect(prop.minLength).toBe(2);
    expect(prop.maxLength).toBe(4);
  });

  it('数组参数的 minLength/maxLength 与 items 仍正常输出', () => {
    const registry = new ToolRegistry();
    registerFakeTool(registry, 'array_len_tool', [
      {
        name: 'items',
        type: 'array',
        description: '',
        required: false,
        minLength: 1,
        maxLength: 3,
        items: { type: 'string' },
      },
    ]);

    const schema = registry
      .getToolSchemas()
      .find((s) => s.name === 'array_len_tool');
    const prop = schema?.input_schema.properties.items as Record<
      string,
      unknown
    >;
    expect(prop.minLength).toBe(1);
    expect(prop.maxLength).toBe(3);
    expect(prop.items).toBeDefined();
  });

  it('定义式工具字符串 validation 长度约束在 schema 可见', () => {
    const registry = new ToolRegistry();
    registry.registerDefinition(
      {
        name: 'def_len_tool',
        description: 'def',
        parameters: [
          {
            name: 'text',
            type: 'string',
            description: '',
            validation: { minLength: 2, maxLength: 4 },
          },
        ],
      },
      async () => ({ success: true }) as never
    );

    const schema = registry
      .getToolSchemas()
      .find((s) => s.name === 'def_len_tool');
    const prop = schema?.input_schema.properties.text as Record<
      string,
      unknown
    >;
    expect(prop.minLength).toBe(2);
    expect(prop.maxLength).toBe(4);
  });
});
