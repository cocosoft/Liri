/**
 * Zod schema → JSON Schema 版本分流（2026-11-30，用户裁定引入）
 *
 * 存量工具的 `inputSchema` 多为 Zod v3，而 `@openliri/infra/utils/zodToJsonSchema`
 * 只支持 Zod v4 ⇒ 直接转换会抛 `schema._zod.def` 相关 TypeError。本用例锁：
 * 两个版本都能转、非 schema 回退最小对象、同引用走缓存。
 */
import { describe, expect, it } from 'bun:test';
import { z as z3 } from 'zod';
import { z as z4 } from 'zod/v4';

import { zodSchemaToJsonSchema } from '../../src/tools/utils/zodSchemaToJson.js';

describe('zodSchemaToJsonSchema（按版本分流）', () => {
  it('Zod v3 schema ⇒ 转出 properties 与 required', () => {
    const json = zodSchemaToJsonSchema(
      z3.object({ command: z3.string(), timeout: z3.number().optional() })
    );

    expect(json).toMatchObject({ type: 'object' });
    expect(Object.keys(json.properties as Record<string, unknown>)).toEqual([
      'command',
      'timeout',
    ]);
    expect(json.required).toEqual(['command']);
  });

  it('Zod v4 schema ⇒ 转出 properties', () => {
    const json = zodSchemaToJsonSchema(z4.object({ a: z4.string() }));

    expect(json).toMatchObject({ type: 'object' });
    expect(Object.keys(json.properties as Record<string, unknown>)).toEqual([
      'a',
    ]);
  });

  it('非 schema（缺失 / 非对象）⇒ 最小 { type: object }', () => {
    expect(zodSchemaToJsonSchema(undefined)).toEqual({ type: 'object' });
    expect(zodSchemaToJsonSchema(null)).toEqual({ type: 'object' });
    expect(zodSchemaToJsonSchema('nope')).toEqual({ type: 'object' });
  });

  it('同一 schema 引用复用缓存（返回同一对象）', () => {
    const schema = z3.object({ x: z3.string() });
    expect(zodSchemaToJsonSchema(schema)).toBe(zodSchemaToJsonSchema(schema));
  });

  it('v3 嵌套对象内联展开（不产生 $ref，消费方无需解析 definitions）', () => {
    const json = zodSchemaToJsonSchema(
      z3.object({ nested: z3.object({ deep: z3.string() }) })
    );

    expect(JSON.stringify(json)).not.toContain('$ref');
    expect(
      (json.properties as Record<string, { properties?: unknown }>).nested
        .properties
    ).toHaveProperty('deep');
  });
});
