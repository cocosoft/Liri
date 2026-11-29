/**
 * MCP `tools/list` 的工具定义映射（2026-11-30）
 *
 * **单一事实源**：直接复用 LLM 工具面同款的 `ToolRegistry.getToolSchemas()` ——
 * 它由 `getInfo().params` 生成 JSON Schema（见 `ToolRegistry#getToolSchemas`），
 * 因此这里**不再做任何 zod 转换**。
 *
 * 为什么这样修（真机取证）：
 * - 旧实现把 `tool.inputSchema` 直接丢给 `zodToJsonSchema`（仅支持 **Zod v4**）；
 *   而 `getAllTools()` 返回的是 `ToolLazyWrapper`，其上**没有** `inputSchema`
 *   （只有 `params` + `getInfo()`）⇒ 逐个失败 ⇒ 整表塌成 `[]`。
 * - 改为读注册表的 schema 投影后：与模型看到的工具面**同源**，且**不触发** 63 个工具
 *   的强制解包（保留懒加载语义）。
 */
import type { ToolSchema } from '../tools/ToolRegistry.js';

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
 * 把注册表的工具 schema 投影映射为 MCP 定义。
 *
 * - `input_schema` 原样透传（已是 `{ type: 'object', properties, required }`）；
 * - `output_schema` 仅在根级为 `type: 'object'` 时透传 —— MCP SDK 对出参结构有此约束
 *   （数组/标量出参见 `ToolSchema.output_schema` 注释，不下发）。
 */
export function buildMcpToolList(schemas: ToolSchema[]): McpToolDefinition[] {
  return schemas.map((schema) => {
    const outputSchema = schema.output_schema as { type?: unknown } | undefined;
    const def: McpToolDefinition = {
      name: schema.name,
      description: schema.description,
      inputSchema:
        schema.input_schema as unknown as McpToolDefinition['inputSchema'],
    };
    if (outputSchema && outputSchema.type === 'object') {
      def.outputSchema =
        outputSchema as unknown as McpToolDefinition['outputSchema'];
    }
    return def;
  });
}
