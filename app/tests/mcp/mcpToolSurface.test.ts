/**
 * MCP `tools/list` 工具面映射（2026-11-30）
 *
 * 现场：`bun run src/pyapp.ts mcp` 的 `tools/list` 恒返回 `[]`（内联/管道两轨均 0）。
 * 根因：ListTools 把 `tool.inputSchema` 交给仅支持 Zod v4 的转换器，而 `getAllTools()`
 * 返回的是 `ToolLazyWrapper` —— 其上**没有** `inputSchema`（只有 `params`/`getInfo()`）
 * ⇒ 转换逐个失败、整表塌空。
 *
 * 修法（本文件锁定）：工具面改读 `ToolRegistry.getToolSchemas()`（与 LLM 工具面同源，
 * 由 `params` 生成 JSON Schema），映射时原样透传。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { buildMcpToolList } from '../../src/entrypoints/mcpToolList.js';
import type { ToolSchema } from '../../src/tools/ToolRegistry.js';

const SRC = join(import.meta.dir, '..', '..', 'src');

function mkSchema(over: Partial<ToolSchema> = {}): ToolSchema {
  return {
    name: 'demo',
    description: 'demo tool',
    input_schema: {
      type: 'object',
      properties: { command: { type: 'string' } },
      required: ['command'],
    },
    ...over,
  } as ToolSchema;
}

describe('buildMcpToolList', () => {
  it('input_schema 原样透传（LLM 同源），描述一并带出', () => {
    const list = buildMcpToolList([mkSchema()]);

    expect(list).toHaveLength(1);
    expect(list[0]?.name).toBe('demo');
    expect(list[0]?.description).toBe('demo tool');
    expect(list[0]?.inputSchema).toMatchObject({
      type: 'object',
      required: ['command'],
    });
    expect(Object.keys(list[0]?.inputSchema.properties ?? {})).toEqual([
      'command',
    ]);
  });

  it('output_schema 仅根级 object 透传；array / 标量不下发（MCP SDK 约束）', () => {
    const objectOut = buildMcpToolList([
      mkSchema({ output_schema: { type: 'object', properties: {} } }),
    ]);
    expect(objectOut[0]?.outputSchema).toMatchObject({ type: 'object' });

    const arrayOut = buildMcpToolList([
      mkSchema({ output_schema: { type: 'array' } }),
    ]);
    expect(arrayOut[0]?.outputSchema).toBeUndefined();
  });

  it('空注册表 ⇒ 空列表（不抛）', () => {
    expect(buildMcpToolList([])).toEqual([]);
  });

  it('接线守卫：ListTools 必须从 `getToolSchemas()` 取工具面', () => {
    const mcpSrc = readFileSync(join(SRC, 'entrypoints', 'mcp.ts'), 'utf8');
    expect(mcpSrc).toContain('getToolSchemas()');
  });
});
