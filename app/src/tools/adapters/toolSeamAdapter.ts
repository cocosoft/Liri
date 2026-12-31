/**
 * K2-0：现有 Liri Tool 列表 → kernel ToolSeam 的提供者适配器。
 *
 * 保持旧工具执行链（权限/审批/沙箱）不变；seam 只负责统一描述与调用入口，
 * 方便 agent/能力包/插件后续只依赖 kernel 契约。
 */
import type { Tool } from '@openliri/infra/utils/toolContract';
import type {
  ToolDescriptor,
  ToolInvocation,
  ToolSeam,
  ToolSeamResult,
} from '@openliri/kernel';

interface ToolLikeInfo {
  description?: string;
  inputJSONSchema?: Record<string, unknown>;
  outputJsonSchema?: Record<string, unknown>;
  readOnly?: boolean;
}

interface ToolLikeResult {
  status?: string;
  success?: boolean;
  data?: unknown;
  output?: unknown;
  error?: string;
  failureKind?: string;
}

function asToolLikeInfo(tool: Tool): ToolLikeInfo {
  try {
    return (tool.getInfo?.() ?? {}) as ToolLikeInfo;
  } catch {
    // @ignore-catch — 个别旧工具 getInfo 抛错时退回静态字段
    return {};
  }
}

export function toolDescriptorFromTool(tool: Tool): ToolDescriptor {
  const info = asToolLikeInfo(tool);
  return {
    name: tool.name,
    description: tool.description ?? info.description ?? '',
    ...((info.inputJSONSchema ?? tool.inputJSONSchema)
      ? {
          inputSchema: (info.inputJSONSchema ?? tool.inputJSONSchema) as Record<
            string,
            unknown
          >,
        }
      : {}),
    ...((info.outputJsonSchema ?? tool.outputJsonSchema)
      ? {
          outputSchema: (info.outputJsonSchema ??
            tool.outputJsonSchema) as Record<string, unknown>,
        }
      : {}),
    readOnly: Boolean(
      tool.isReadOnly?.() ?? info.readOnly ?? tool.riskClass === 'read'
    ),
    ...(tool.riskClass ? { riskClass: tool.riskClass } : {}),
  };
}

function toToolSeamResult(result: ToolLikeResult): ToolSeamResult {
  const failed =
    result.status === 'failure' ||
    (result.status === undefined && result.success === false);
  if (failed) {
    return {
      status: 'failure',
      ...(result.error ? { error: result.error } : {}),
      ...(typeof result.failureKind === 'string'
        ? { failureKind: result.failureKind as ToolSeamResult['failureKind'] }
        : { failureKind: 'tool_failure' as const }),
    };
  }
  return {
    status: 'success',
    ...(result.data !== undefined ? { data: result.data } : {}),
    ...(typeof result.output === 'string' ? { output: result.output } : {}),
  };
}

export function createToolSeamFromTools(tools: readonly Tool[]): ToolSeam {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  return {
    list: () => tools.map(toolDescriptorFromTool),
    execute: async (invocation: ToolInvocation): Promise<ToolSeamResult> => {
      const tool = byName.get(invocation.name);
      if (!tool) {
        return {
          status: 'failure',
          failureKind: 'tool_failure',
          error: `Tool not found in seam: ${invocation.name}`,
        };
      }
      const abortController = new AbortController();
      if (invocation.signal) {
        if (invocation.signal.aborted) abortController.abort();
        else
          invocation.signal.addEventListener(
            'abort',
            () => abortController.abort(),
            { once: true }
          );
      }
      try {
        const result = (await tool.execute(
          invocation.input as never,
          {
            sessionId: invocation.sessionId,
            toolUseId: invocation.callId,
            abortController,
            options: { cwd: process.cwd() },
            getAppState: () => ({}),
            setAppState: () => {},
          } as never
        )) as ToolLikeResult;
        return toToolSeamResult(result);
      } catch (error) {
        return {
          status: 'failure',
          failureKind: 'tool_failure',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}
