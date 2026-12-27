/**
 * ToolDefinitionAdapter — 将 CC 风格的 ToolDefinition + ToolImplementation
 * 包装为原始 Tool 接口实例，统一注册到 ToolRegistry。
 */
import type {
  Tool,
  ToolInfo,
  ToolParam,
  ToolCallProgress,
} from '@openliri/infra/utils/toolContract/Tool';
import { ToolTag } from '@openliri/infra/utils/toolContract/Tool';
// C1（2026-10-09）：executionId 熵源改用 crypto
import { randomIdSuffix } from '@openliri/infra/utils/common';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import {
  ToolExecutionStatus,
  type ToolResult,
} from '@openliri/infra/utils/toolContract/ToolResult';
import type { PermissionResult } from '@openliri/infra/utils/toolContract/PermissionResult';
import type { ToolValidationResult } from '@openliri/infra/utils/toolContract/Tool';
import type { ToolRiskClass } from '@openliri/infra/utils/toolContract/Tool';
import type {
  ToolDefinition,
  ToolParameter,
  ToolImplementation,
  ToolExecutionContext,
  ToolExecutionResult,
} from '@openliri/infra/utils/toolContract/ToolTypes';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('tools:utils:ToolDefinitionAdapter');

function mapToolParam(p: ToolParameter): ToolParam {
  return {
    name: p.name,
    type: p.type,
    description: p.description,
    required: p.required ?? false,
    default: p.default,
  };
}

function buildToolExecutionContext(
  input: unknown,
  context: ToolUseContext,
  definition: ToolDefinition
): ToolExecutionContext {
  const params =
    input && typeof input === 'object'
      ? (input as Record<string, unknown>)
      : {};
  return {
    executionId: `exec_${Date.now()}_${randomIdSuffix(9)}`,
    userId: context.policyContext?.userId ?? '',
    sessionId: context.sessionId ?? 'default',
    workingDirectory: context.options?.cwd ?? process.cwd(),
    environment: context.options?.environment ?? {},
    parameters: params,
    config: definition.config ?? {},
    options: {
      timeout: definition.timeout ?? 30000,
    },
  };
}

function serializeToolOutput(output: unknown): string | undefined {
  if (output === undefined) return undefined;
  if (typeof output === 'string') return output;
  try {
    const json = JSON.stringify(output);
    return typeof json === 'string' ? json : String(output);
  } catch {
    return String(output);
  }
}

function mapExecutionResult(
  result: ToolExecutionResult,
  executionTime: number
): ToolResult {
  return {
    success: result.success,
    data: result.output,
    output: serializeToolOutput(result.output),
    error: result.error,
    executionTime,
    status: result.success
      ? ToolExecutionStatus.SUCCESS
      : ToolExecutionStatus.FAILURE,
    // §8.7（2026-12-01）：插件式工具声明的失败分类必须透传，否则事件层空归因
    ...(result.failureKind ? { failureKind: result.failureKind } : {}),
  };
}

function buildToolInfo(definition: ToolDefinition): ToolInfo {
  return {
    name: definition.name,
    description: definition.description,
    params: (definition.parameters ?? []).map(mapToolParam),
    enabled: definition.enabled ?? true,
    readOnly: false,
    destructive: false,
    concurrencySafe: false,
    deferred: false,
    alwaysLoad: false,
    interruptBehavior: 'block',
    maxResultSizeChars: undefined,
    tags: definition.tags?.filter((t): t is ToolTag =>
      Object.values<string>(ToolTag).includes(t)
    ),
  };
}

export class ToolDefinitionAdapter implements Tool {
  readonly name: string;
  readonly description: string;
  readonly params: ToolParam[];

  private definition: ToolDefinition;
  private implementation: ToolImplementation;
  private info: ToolInfo;

  constructor(definition: ToolDefinition, implementation: ToolImplementation) {
    this.definition = definition;
    this.implementation = implementation;
    this.info = buildToolInfo(definition);
    this.name = definition.name;
    this.description = definition.description;
    this.params = this.info.params;
  }

  getInfo(): ToolInfo {
    return this.info;
  }

  isEnabled(): boolean {
    return this.info.enabled;
  }

  isReadOnly(_input?: Record<string, unknown>): boolean {
    return this.info.readOnly;
  }

  /**
   * §13.4 ①（2026-11-27）：定义式（插件 / 外部）工具**不得**用 `isReadOnly` 自报换取自动放行。
   *
   * 这些工具没有 `TOOL_EFFECTS` 条目（`TOOL_EFFECTS` 只覆盖内建工具），自报"只读"即可
   * 绕过审批等于把档位交给被审对象自述 ⇒ 这里一律 `undeclared`（⇒ 人工审批）。
   * 需要免问的工具必须在自己的实现里声明 `riskClass` / `riskClassFor`。
   */
  getRiskClass(): ToolRiskClass {
    return 'undeclared';
  }

  isDestructive(_input?: Record<string, unknown>): boolean {
    return this.info.destructive;
  }

  isConcurrencySafe(_input?: Record<string, unknown>): boolean {
    return this.info.concurrencySafe;
  }

  interruptBehavior(): 'cancel' | 'block' {
    return 'block';
  }

  async execute(
    input: unknown,
    context: ToolUseContext,
    _onProgress?: ToolCallProgress
  ): Promise<ToolResult> {
    const startTime = Date.now();
    const execContext = buildToolExecutionContext(
      input,
      context,
      this.definition
    );

    try {
      const result = await this.implementation(execContext);
      const executionTime = Date.now() - startTime;
      return mapExecutionResult(result, executionTime);
    } catch (error) {
      const executionTime = Date.now() - startTime;
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        executionTime,
        status: ToolExecutionStatus.FAILURE,
      };
    }
  }

  async checkPermissions(
    _input: unknown,
    _context: ToolUseContext
  ): Promise<PermissionResult> {
    return { behavior: 'allow' };
  }

  validateInput(_input: unknown): ToolValidationResult {
    return { result: true };
  }
}
