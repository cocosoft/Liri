/**
 * MCP `tools/call` 执行适配：统一走 `ToolManager.executeTool` → `authorizeToolCall`，
 * 不直接调用 `tool.call` 绕过权限链。
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { jsonStringify } from '@openliri/infra/performance';
import { getLogger } from '@openliri/infra/monitoring';
import { getErrorParts } from '@openliri/infra/utils/toolErrors';

import {
  findToolByName,
  type Tool,
  type ToolResult,
} from '../tools/types/Tool';
import type { ToolUseContext } from '../tools/types/ToolUseContext';

const logger = getLogger('entrypoints:mcp');

export interface McpToolExecutor {
  executeTool(
    name: string,
    input: unknown,
    context: unknown
  ): Promise<ToolResult>;
}

export interface McpCallToolDeps {
  toolManager: McpToolExecutor;
  tools: Tool[];
  toolUseContext: ToolUseContext;
}

function errorResult(message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
  };
}

export async function handleMcpCallTool(
  deps: McpCallToolDeps,
  name: string,
  args: Record<string, unknown>
): Promise<CallToolResult> {
  const tool = findToolByName(deps.tools, name);
  if (!tool) {
    return errorResult(`Tool ${name} not found`);
  }
  if (!tool.isEnabled()) {
    return errorResult(`Tool ${name} is not enabled`);
  }
  const validationResult = tool.validateInput?.(args);
  if (validationResult && !validationResult.result) {
    return errorResult(
      `Tool ${name} input is invalid: ${validationResult.message}`
    );
  }
  return executeMcpToolCall(deps.toolManager, name, args, deps.toolUseContext);
}

export async function executeMcpToolCall(
  toolManager: McpToolExecutor,
  name: string,
  args: Record<string, unknown>,
  context: ToolUseContext
): Promise<CallToolResult> {
  try {
    const finalResult = await toolManager.executeTool(name, args, context);
    if (finalResult && finalResult.success === false) {
      return errorResult(finalResult.error ?? `Tool ${name} failed`);
    }
    return {
      content: [
        {
          type: 'text',
          text:
            typeof finalResult === 'string'
              ? finalResult
              : jsonStringify((finalResult as { data?: unknown })?.data),
        },
      ],
    };
  } catch (error) {
    const e = error instanceof Error ? error : new Error(String(error));
    logger.error(`Error executing tool ${name}`, { error: e });

    const parts =
      error instanceof Error ? getErrorParts(error) : [String(error)];
    const errorText = parts.filter(Boolean).join('\n').trim() || 'Error';

    return errorResult(errorText);
  }
}
