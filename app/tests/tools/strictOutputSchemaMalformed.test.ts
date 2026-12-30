/**
 * strictOutputSchema 与 resolveToolOutputSchema 畸形声明回归（issue #2448）。
 */
import { describe, expect, it } from 'bun:test';
import { ToolRegistry } from '../../src/tools/ToolRegistry';
import type { Tool } from '../../src/tools/types/Tool';

function fakeTool(name: string, outputJsonSchema?: unknown): Tool {
  return {
    name,
    description: 'probe',
    params: [],
    outputJsonSchema,
    getInfo: () => ({
      name,
      description: 'probe',
      params: [],
      outputJsonSchema,
    }),
  } as unknown as Tool;
}

describe('outputJsonSchema 形状校验（issue #2448）', () => {
  it('strictOutputSchema 拒绝 null/{}/缺 type/非法 type/数组 properties', () => {
    const registry = new ToolRegistry();
    const invalid: unknown[] = [
      null,
      {},
      { type: 'bogus' },
      { type: 'object' },
      { type: 'object', properties: [] },
    ];
    for (const [i, schema] of invalid.entries()) {
      expect(() =>
        registry.registerTool(fakeTool(`bad_${i}`, schema), {
          strictOutputSchema: true,
        })
      ).toThrow(/outputJsonSchema/);
    }
    expect(() =>
      registry.registerTool(fakeTool('ok_scalar', { type: 'string' }), {
        strictOutputSchema: true,
      })
    ).not.toThrow();
  });

  it('默认兼容注册的畸形 properties 数组回退 generic schema 而非透出数组', () => {
    const registry = new ToolRegistry();
    registry.registerTool(
      fakeTool('bad_shape', { type: 'object', properties: [] })
    );
    const schema = registry
      .getToolSchemas()
      .find((s) => s.name === 'bad_shape')!.output_schema;
    expect(schema.type).toBe('object');
    expect(Array.isArray(schema.properties)).toBe(false);
  });
});
