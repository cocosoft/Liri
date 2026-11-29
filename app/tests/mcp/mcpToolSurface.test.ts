/**
 * MCP `tools/list` 定义转换守卫（2026-11-30）
 *
 * 现场：`bun run src/pyapp.ts mcp` 的 `tools/list` 恒返回 `[]`（真机：内联/管道两轨均 0）。
 * 两层原因：
 * ① 整表共用一个 `try` ⇒ 任一工具转换失败即整表塌空（CS03-002 静默降级）——本文件锁"只跳过失败者"；
 * ② **根因未修**：`zodToJsonSchema` 是 Zod v4 实现，而 62 个工具的内置 `inputSchema` 是 Zod v3
 *    ⇒ 62/62 转换失败、`tools/list` 仍为空（彻底修复需引入 v3 转换器或迁移 schema，待裁定）。
 *
 * 故这里用 **v4 schema** 验"正常路径"，用 **v3 schema** 固证"当前真实现状会被跳过"。
 */
import { describe, expect, it } from 'bun:test';
import { z as z3 } from 'zod';
import { z as z4 } from 'zod/v4';

import { buildMcpToolList } from '../../src/entrypoints/mcpToolList.js';

/** 最小工具桩（只覆盖 buildMcpToolList 消费的字段） */
function mkTool(over: Record<string, unknown> = {}): never {
  return {
    name: 'demo',
    description: 'demo tool',
    inputSchema: z4.object({ a: z4.string() }),
    ...over,
  } as never;
}

describe('buildMcpToolList', () => {
  it('Zod v4 schema ⇒ 生成 name/description/inputSchema', async () => {
    const list = await buildMcpToolList([mkTool()]);

    expect(list).toHaveLength(1);
    expect(list[0]?.name).toBe('demo');
    expect(list[0]?.description).toBe('demo tool');
    expect(list[0]?.inputSchema).toMatchObject({ type: 'object' });
  });

  it('Zod v3 schema（当前 62 个工具的真实现状）⇒ 仅跳过它，不连累其他工具', async () => {
    const list = await buildMcpToolList([
      mkTool({ name: 'okV4' }),
      mkTool({ name: 'legacyV3', inputSchema: z3.object({ b: z3.string() }) }),
    ]);

    expect(list.map((t) => t.name)).toEqual(['okV4']);
  });

  it('getDescription 抛错同样只跳过该工具', async () => {
    const throwing = mkTool({
      name: 'boom',
      getDescription: async () => {
        throw new Error('description failed');
      },
    });
    const list = await buildMcpToolList([throwing, mkTool({ name: 'ok2' })]);

    expect(list.map((t) => t.name)).toEqual(['ok2']);
  });
});
