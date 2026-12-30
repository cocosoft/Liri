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
  const validation = p.validation;
  return {
    name: p.name,
    type: p.type,
    description: p.description,
    required: p.required ?? false,
    default: p.default,
    ...(p.options ? { enum: p.options } : {}),
    ...(validation?.min !== undefined ? { minimum: validation.min } : {}),
    ...(validation?.max !== undefined ? { maximum: validation.max } : {}),
    ...(validation?.minLength !== undefined
      ? { minLength: validation.minLength }
      : {}),
    ...(validation?.maxLength !== undefined
      ? { maxLength: validation.maxLength }
      : {}),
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

function cloneToolInfoValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => cloneToolInfoValue(item)) as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = cloneToolInfoValue(item);
    }
    return out as T;
  }
  return value;
}

function cloneToolInfo(info: ToolInfo): ToolInfo {
  return cloneToolInfoValue(info);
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

function isValidDefinitionType(value: unknown, type: string): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return (
        typeof value === 'object' && value !== null && !Array.isArray(value)
      );
    default:
      return false;
  }
}

function validateDefinitionInput(
  definition: ToolDefinition,
  input: unknown
): ToolValidationResult {
  const params =
    input && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};

  for (const p of definition.parameters ?? []) {
    const value = params[p.name];
    const isMissing =
      !(p.name in params) || value === undefined || value === null;

    if (p.required && isMissing) {
      return {
        result: false,
        message: `Missing required parameter: ${p.name}`,
      };
    }
    if (isMissing) continue;

    if (!isValidDefinitionType(value, p.type)) {
      return {
        result: false,
        message: `Invalid type for parameter ${p.name}: expected ${p.type}`,
      };
    }

    if (p.options && p.options.length > 0) {
      if (!p.options.includes(String(value))) {
        return {
          result: false,
          message: `Invalid value for parameter ${p.name}: expected one of ${p.options.join(', ')}`,
        };
      }
    }

    const validation = p.validation;
    if (!validation) continue;

    if (typeof value === 'number') {
      if (validation.min !== undefined && value < validation.min) {
        return {
          result: false,
          message: `Parameter ${p.name} must be >= ${validation.min}`,
        };
      }
      if (validation.max !== undefined && value > validation.max) {
        return {
          result: false,
          message: `Parameter ${p.name} must be <= ${validation.max}`,
        };
      }
    }

    if (typeof value === 'string' || Array.isArray(value)) {
      if (
        validation.minLength !== undefined &&
        value.length < validation.minLength
      ) {
        return {
          result: false,
          message: `Parameter ${p.name} must be at least ${validation.minLength} characters`,
        };
      }
      if (
        validation.maxLength !== undefined &&
        value.length > validation.maxLength
      ) {
        return {
          result: false,
          message: `Parameter ${p.name} must be at most ${validation.maxLength} characters`,
        };
      }
    }

    if (validation.pattern !== undefined && typeof value === 'string') {
      try {
        if (!new RegExp(validation.pattern).test(value)) {
          return {
            result: false,
            message: `Parameter ${p.name} does not match pattern ${validation.pattern}`,
          };
        }
      } catch {
        return {
          result: false,
          message: `Invalid validation pattern for parameter ${p.name}`,
        };
      }
    }

    if (validation.validator) {
      try {
        if (!validation.validator(value)) {
          return {
            result: false,
            message: `Invalid value for parameter ${p.name}`,
          };
        }
      } catch {
        return {
          result: false,
          message: `Invalid value for parameter ${p.name}`,
        };
      }
    }
  }

  return { result: true };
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
    // #1910：返回防御性拷贝，避免调用方篡改内部 schema/描述/参数元数据
    return cloneToolInfo(this.info);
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

  validateInput(input: unknown): ToolValidationResult {
    const definition = this.definition;
    return validateDefinitionInput(definition, input);
  }
}
