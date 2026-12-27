import { describe, expect, it } from 'bun:test';

import { ToolRegistry } from '@modules/tool/ToolRegistry';
import type { ToolParam } from '@openliri/infra/utils/toolContract/Tool';

function registerTool(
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

interface NestedSchemaProperty {
  minLength?: number;
  maxLength?: number;
  default?: unknown;
  enum?: string[];
  minimum?: number;
  maximum?: number;
}

interface NestedRowsProperty {
  items?: {
    properties?: Record<string, NestedSchemaProperty>;
    required?: string[];
  };
}

describe('ToolRegistry.getToolSchemas 嵌套子参数约束透传', () => {
  it('数组 items.properties 子参数透传 minLength/maxLength/default', () => {
    const registry = new ToolRegistry();
    registerTool(registry, 'nested_tool', [
      {
        name: 'rows',
        type: 'array',
        description: '',
        required: true,
        items: {
          type: 'object',
          properties: {
            code: {
              name: 'code',
              type: 'string',
              description: 'code',
              required: true,
              default: 'AB',
              minLength: 2,
              maxLength: 5,
              enum: ['AB', 'CD'],
            },
            count: {
              name: 'count',
              type: 'number',
              description: 'count',
              required: false,
              minimum: 1,
              maximum: 9,
            },
          },
        },
      },
    ]);

    const schema = registry
      .getToolSchemas()
      .find((s) => s.name === 'nested_tool');
    const rows = (
      schema?.input_schema.properties as unknown as Record<
        string,
        NestedRowsProperty
      >
    ).rows;

    const code = rows?.items?.properties?.code;
    expect(code?.minLength).toBe(2);
    expect(code?.maxLength).toBe(5);
    expect(code?.default).toBe('AB');

    const count = rows?.items?.properties?.count;
    expect(code?.enum).toEqual(['AB', 'CD']);
    expect(count?.minimum).toBe(1);
    expect(count?.maximum).toBe(9);
    expect(rows?.items?.required).toEqual(['code']);
  });

  it('顶层字符串参数长度约束仍正常输出', () => {
    const registry = new ToolRegistry();
    registerTool(registry, 'top_len_tool', [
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
      .find((s) => s.name === 'top_len_tool');
    const text = (
      schema?.input_schema.properties as unknown as Record<
        string,
        NestedSchemaProperty
      >
    ).text;
    expect(text.minLength).toBe(2);
    expect(text.maxLength).toBe(4);
  });
});
