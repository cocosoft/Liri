/** 把 DSH 斜杠命令执行桥接暴露为可选的 Liri 工具（默认关闭，走 Liri 审批链）。 */

import type { Tool, ToolParam } from '@openliri/infra/utils/toolContract/Tool';

import type { DshBridgeClient } from './bridgeClient';
import type { DshLiriToolResult } from './dshToolAdapter';

export interface DshLiriCommandToolOptions {
  toolName?: string;
  timeoutMs?: number;
}

export const DEFAULT_DSH_COMMAND_TOOL_NAME = 'dsh__slash_command';

export function createLiriDshCommandTool(
  client: Pick<DshBridgeClient, 'executeCommand'>,
  options: DshLiriCommandToolOptions = {}
): Tool {
  const name = options.toolName ?? DEFAULT_DSH_COMMAND_TOOL_NAME;
  const description =
    'Execute a DSH slash command (e.g. /permission) inside the embedded DeepSeek Harness runtime.';
  const inputJSONSchema = {
    type: 'object',
    properties: {
      line: {
        type: 'string',
        description: 'DSH slash command line, e.g. /permission',
      },
      cwd: {
        type: 'string',
        description: 'Optional working directory for the ephemeral DSH agent',
      },
    },
    required: ['line'],
  };
  const params: ToolParam[] = [
    {
      name: 'line',
      type: 'string',
      description: 'DSH slash command line, e.g. /permission',
      required: true,
    },
    {
      name: 'cwd',
      type: 'string',
      description: 'Optional working directory for the ephemeral DSH agent',
      required: false,
    },
  ];
  const outputJsonSchema = { type: 'object' };
  const tool = {
    name,
    description,
    params,
    aliases: [],
    inputJSONSchema,
    outputJsonSchema,
    riskClass: 'write',
    isEnabled: () => true,
    isReadOnly: () => false,
    isDestructive: () => true,
    isConcurrencySafe: () => false,
    execute: async (input: unknown): Promise<DshLiriToolResult> => {
      const args =
        input && typeof input === 'object' && !Array.isArray(input)
          ? (input as Record<string, unknown>)
          : {};
      const line = typeof args.line === 'string' ? args.line.trim() : '';
      if (!line) {
        return {
          success: false,
          output: '',
          error: 'line is required',
          status: 'failure',
          failureKind: 'INVALID_ARGUMENT',
        };
      }
      const cwd = typeof args.cwd === 'string' ? args.cwd.trim() : '';
      try {
        const result = await client.executeCommand(line, {
          ...(cwd ? { cwd } : {}),
          ...(options.timeoutMs !== undefined
            ? { timeoutMs: options.timeoutMs }
            : {}),
        });
        if (!result.executed) {
          return {
            success: false,
            output: '',
            data: result,
            error: 'DSH command not found or not executed',
            status: 'failure',
            failureKind: 'COMMAND_NOT_EXECUTED',
          };
        }
        const kind = result.result?.kind ?? 'success';
        const text = result.result?.text ?? '';
        if (kind === 'error') {
          return {
            success: false,
            output: text,
            data: result,
            error: text || 'DSH command failed',
            status: 'failure',
            failureKind: 'DSH_COMMAND_ERROR',
          };
        }
        return {
          success: true,
          output: text,
          data: result,
          status: 'success',
        };
      } catch (error) {
        return {
          success: false,
          output: '',
          error: `DSH command execution failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
          status: 'failure',
          failureKind: 'DSH_COMMAND_FAILED',
        };
      }
    },
    getInfo: () => ({
      name,
      description,
      params,
      aliases: [],
      inputJSONSchema,
      outputJsonSchema,
      readOnly: false,
      destructive: true,
      concurrencySafe: false,
    }),
  } as unknown as Tool;
  return tool;
}
