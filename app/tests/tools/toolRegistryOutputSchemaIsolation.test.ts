/**
 * #1935：ToolRegistry.getToolSchemas 的 output_schema 防御性拷贝。
 */
import { describe, expect, it } from 'bun:test';
import { ToolRegistry } from '@modules/tool/ToolRegistry';

describe('#1935 getToolSchemas output_schema 隔离', () => {
  it('修改返回 schema 的嵌套结构不影响后续读取与工具声明', () => {
    const registry = new ToolRegistry();
    const output = {
      type: 'object',
      properties: { x: { type: 'string' } },
      required: ['x'],
    };
    const tool = {
      name: 'x',
      aliases: [],
      params: [],
      outputJsonSchema: output,
      getInfo: () => ({
        name: 'x',
        description: '',
        params: [],
        enabled: true,
        readOnly: false,
        destructive: false,
        concurrencySafe: false,
        deferred: false,
        alwaysLoad: false,
        interruptBehavior: 'block',
        outputJsonSchema: output,
      }),
    };
    registry.registerTool(tool as never);

    const s1 = registry.getToolSchemas()[0]!;
    const schema = s1.output_schema as unknown as {
      properties: { x: { type: string } };
    };
    schema.properties.x.type = 'hacked';
    expect(
      (
        registry.getToolSchemas()[0]!.output_schema as unknown as {
          properties: { x: { type: string } };
        }
      ).properties.x.type
    ).toBe('string');
    expect(output.properties.x.type).toBe('string');
  });
});
