/**
 * MCP `tools/list` 的工具定义转换（2026-11-30）
 *
 * 从 `entrypoints/mcp.ts` 抽出：一是便于单测（**不引入 MCP SDK / sandbox / commands** 等重模块，
 * 避免测试进程内的全局副作用），二是把"单个工具失败只跳过该工具"的容错固定在一处。
 *
 * 两层事实（如实）：
 * ① 此前整表共用一个 `try` ⇒ 任一工具转换失败即整表塌成 `[]`（CS03-002 静默降级）—— 已修；
 * ② **根因未修**：`zodToJsonSchema` 是 Zod v4 实现，而 62 个工具的内置 `inputSchema` 是 Zod v3
 *    ⇒ 62/62 转换失败、`tools/list` 仍为空。彻底修复需引入 v3 转换器（按版本分流）或迁移 schema。
 */
import { getLogger } from '@openliri/infra/monitoring';
import { zodToJsonSchema } from '@openliri/infra/utils/zodToJsonSchema';

import { getEmptyToolPermissionContext } from '../tools/types/PermissionContext';
import type { Tool as AppTool } from '../tools/types/Tool';

const logger = getLogger('entrypoints:mcp');

/** `tools/list` 的单工具定义（MCP SDK 结构所需的最小字段集） */
export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema: {
    [x: string]: unknown;
    type: 'object';
    properties?: Record<string, object>;
    required?: string[];
  };
  outputSchema?: {
    [x: string]: unknown;
    type: 'object';
    properties?: Record<string, object>;
    required?: string[];
  };
}

/**
 * 把应用工具转换为 `tools/list` 的定义表。
 *
 * 单个工具的 `zodToJsonSchema` / `getDescription` 失败 ⇒ **只跳过该工具**；
 * 失败按批汇总为一条 warning（不逐工具刷屏）。
 */
export async function buildMcpToolList(
  tools: AppTool[]
): Promise<McpToolDefinition[]> {
  const toolPermissionContext = getEmptyToolPermissionContext();
  const failed: string[] = [];
  const defs = await Promise.all(
    tools.map(async (tool): Promise<McpToolDefinition | null> => {
      try {
        let outputSchema: McpToolDefinition['outputSchema'];
        if (tool.outputSchema) {
          const convertedSchema = zodToJsonSchema(
            tool.outputSchema as unknown as Parameters<
              typeof zodToJsonSchema
            >[0]
          );
          // MCP SDK 要求 outputSchema 在根级别有 type: "object"
          // 跳过根级别有 anyOf/oneOf 的模式（来自 z.union, z.discriminatedUnion 等）
          if (
            typeof convertedSchema === 'object' &&
            convertedSchema !== null &&
            'type' in convertedSchema &&
            convertedSchema.type === 'object'
          ) {
            outputSchema = convertedSchema as McpToolDefinition['outputSchema'];
          }
        }
        return {
          name: tool.name,
          description:
            (await tool.getDescription?.(
              (tool.inputSchema as unknown as Record<string, unknown>) || {},
              {
                isNonInteractiveSession: true,
                toolPermissionContext,
              }
            )) || tool.description,
          inputSchema: (zodToJsonSchema(
            tool.inputSchema as unknown as Parameters<typeof zodToJsonSchema>[0]
          ) ?? { type: 'object' }) as McpToolDefinition['inputSchema'],
          outputSchema,
        };
      } catch {
        failed.push(tool.name);
        return null;
      }
    })
  );
  if (failed.length > 0) {
    logger.warning(
      `${failed.length} 个工具的 MCP 定义转换失败，已从 tools/list 跳过`,
      { tools: failed.slice(0, 10), total: failed.length }
    );
  }
  return defs.filter((d): d is McpToolDefinition => d !== null);
}
