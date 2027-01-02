/**
 * 出参契约运行期校验（纯函数；P1-3 A 档 2026-09-28，P2-1 2026-11-22 下沉 infra）
 *
 * 为什么在 infra：所有执行入口（ToolExecutor / ToolRegistry / LRO 直调）都要用，
 * 而 app 侧 `@modules/tools` 对 LRO 是**禁止直接 import 的模块**（module-registry 规则）。
 * 放在工具契约旁边（与 `Tool` / `ToolResult` 同目录），各入口只依赖 infra。
 *
 * 语义：
 * - 未声明 `outputSchema` 且未声明 `outputJsonSchema` ⇒ `null`（不校验）；
 * - `data == null` ⇒ `null`（无载荷不校验）；
 * - 有 zod `outputSchema` 时用 `safeParse`；缺省时按模型可见 `outputJsonSchema` 做
 *   同源 JSON Schema 校验（#1617：模型可见声明与执行期校验消费同一份声明）；
 * - 通过 ⇒ `null`；失败 / schema 自身抛错 ⇒ 详情文本。
 * 调用方必须用 {@link buildOutputSchemaFailureResult} 把违规转为结构化失败（fail-closed），
 * 不得继续当作成功结果返回。
 *
 * 观测模式（#1617）：显式开关 `LIRI_TOOL_OUTPUT_SCHEMA_OBSERVE=1`（或调用
 * {@link setOutputSchemaObservationMode}）时违规只记录 `metadata.outputSchemaError` 与
 * 计数，不阻断执行；默认 fail-closed。
 */
import type { Tool, ToolResult } from './Tool';
import { ToolExecutionStatus } from './ToolResult';
import { TOOL_ERROR_CODES } from './toolErrorCodes';
import { readUtilEnv } from '@openliri/infra/utils/envAccess';

export const TOOL_OUTPUT_SCHEMA_ERROR_CODE =
  TOOL_ERROR_CODES.OUTPUT_SCHEMA_INVALID;

export const OUTPUT_SCHEMA_DECLARATION_MISSING_CODE =
  'TOOL_OUTPUT_SCHEMA_DECLARATION_MISSING';

let observationModeOverride: boolean | undefined;
const outputSchemaViolationMetrics = new Map<string, number>();

export function setOutputSchemaObservationMode(
  enabled: boolean | undefined
): void {
  observationModeOverride = enabled;
}

export function isOutputSchemaObservationMode(): boolean {
  if (observationModeOverride !== undefined) return observationModeOverride;
  const raw = readUtilEnv('LIRI_TOOL_OUTPUT_SCHEMA_OBSERVE');
  return raw === '1' || raw === 'true';
}

/** 违规计数（按工具名）；供观测模式/告警聚合使用（进程内有界，随进程重启清零） */
export function getOutputSchemaViolationMetrics(): Record<string, number> {
  return Object.fromEntries(outputSchemaViolationMetrics);
}

export function resetOutputSchemaViolationMetrics(): void {
  outputSchemaViolationMetrics.clear();
}

function recordOutputSchemaViolation(toolName: string): void {
  outputSchemaViolationMetrics.set(
    toolName,
    (outputSchemaViolationMetrics.get(toolName) ?? 0) + 1
  );
}

const ALLOWED_OUTPUT_TYPES = new Set([
  'object',
  'array',
  'string',
  'number',
  'integer',
  'boolean',
  'null',
]);

function schemaTypes(schema: Record<string, unknown>): string[] {
  const raw = schema.type;
  if (typeof raw === 'string') return [raw];
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === 'string');
  }
  if (schema.properties && typeof schema.properties === 'object')
    return ['object'];
  if (schema.items && typeof schema.items === 'object') return ['array'];
  return [];
}

function matchesJsonType(value: unknown, type: string): boolean {
  switch (type) {
    case 'object':
      return (
        typeof value === 'object' && value !== null && !Array.isArray(value)
      );
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      return true;
  }
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function validateJsonSchemaValue(
  value: unknown,
  schema: unknown,
  path: string
): string | null {
  if (schema === true || schema === undefined) return null;
  if (schema === false) return `${path}: schema 拒绝任何值`;
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return `${path}: 非法 JSON Schema（应为对象）`;
  }
  const s = schema as Record<string, unknown>;

  if ('const' in s && !deepEqualJson(value, s.const)) {
    return `${path}: 必须等于 ${JSON.stringify(s.const)}`;
  }
  if (
    Array.isArray(s.enum) &&
    !s.enum.some((item) => deepEqualJson(value, item))
  ) {
    return `${path}: 不在 enum 允许值内`;
  }

  const types = schemaTypes(s);
  if (types.length > 0 && !types.some((type) => matchesJsonType(value, type))) {
    return `${path}: 期望类型 ${types.join('|')}，实际 ${Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value}`;
  }

  if (Array.isArray(s.oneOf)) {
    const matching = s.oneOf.filter(
      (branch) => validateJsonSchemaValue(value, branch, path) === null
    );
    if (matching.length !== 1) {
      return `${path}: 必须恰好满足 oneOf 其中一项`;
    }
  }
  if (Array.isArray(s.anyOf)) {
    const matching = s.anyOf.some(
      (branch) => validateJsonSchemaValue(value, branch, path) === null
    );
    if (!matching) return `${path}: 不满足 anyOf 任一分支`;
  }
  if (Array.isArray(s.allOf)) {
    for (const branch of s.allOf) {
      const error = validateJsonSchemaValue(value, branch, path);
      if (error) return error;
    }
  }

  if (Array.isArray(value)) {
    if (typeof s.minItems === 'number' && value.length < s.minItems) {
      return `${path}: 数组长度 ${value.length} 小于 minItems ${s.minItems}`;
    }
    if (typeof s.maxItems === 'number' && value.length > s.maxItems) {
      return `${path}: 数组长度 ${value.length} 大于 maxItems ${s.maxItems}`;
    }
    if (s.items && typeof s.items === 'object') {
      for (let i = 0; i < value.length; i++) {
        const error = validateJsonSchemaValue(
          value[i],
          s.items,
          `${path}[${i}]`
        );
        if (error) return error;
      }
    }
    return null;
  }

  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    if (Array.isArray(s.required)) {
      for (const key of s.required) {
        if (typeof key === 'string' && !(key in record)) {
          return `${path}.${key}: 缺少必填属性`;
        }
      }
    }
    const properties =
      s.properties && typeof s.properties === 'object'
        ? (s.properties as Record<string, unknown>)
        : {};
    for (const [key, propSchema] of Object.entries(properties)) {
      if (!(key in record)) continue;
      const error = validateJsonSchemaValue(
        record[key],
        propSchema,
        `${path}.${key}`
      );
      if (error) return error;
    }
    if (s.additionalProperties === false) {
      for (const key of Object.keys(record)) {
        if (!(key in properties)) {
          return `${path}.${key}: 不允许的额外属性（additionalProperties=false）`;
        }
      }
    } else if (
      s.additionalProperties &&
      typeof s.additionalProperties === 'object'
    ) {
      for (const key of Object.keys(record)) {
        if (key in properties) continue;
        const error = validateJsonSchemaValue(
          record[key],
          s.additionalProperties,
          `${path}.${key}`
        );
        if (error) return error;
      }
    }
  }

  return null;
}

/** 校验模型可见出参 JSON Schema 声明本身是否合法（启动/门禁 fail-loud 共用） */
export function isValidOutputJsonSchema(declared: unknown): boolean {
  if (!declared || typeof declared !== 'object' || Array.isArray(declared)) {
    return false;
  }
  const schema = declared as Record<string, unknown>;
  const types = schemaTypes(schema);
  if (types.length === 0) return false;
  if (!types.every((type) => ALLOWED_OUTPUT_TYPES.has(type))) return false;
  if (types.includes('object')) {
    if (
      !schema.properties ||
      typeof schema.properties !== 'object' ||
      Array.isArray(schema.properties)
    ) {
      return false;
    }
  }
  if (types.includes('array') && schema.items !== undefined) {
    if (!schema.items || typeof schema.items !== 'object') return false;
  }
  return true;
}

/**
 * 把 outputSchema 违规转为结构化失败结果（fail-closed）。
 * 保留原结果的执行身份/元数据，清空非法 `data` 并写入稳定错误码。
 * 观测模式下仅记录 `metadata.outputSchemaError` 与计数，不改变成功结果。
 */
export function buildOutputSchemaFailureResult(
  toolName: string,
  detail: string,
  result: ToolResult
): ToolResult {
  recordOutputSchemaViolation(toolName);
  if (isOutputSchemaObservationMode()) {
    return {
      ...result,
      metadata: {
        ...(result.metadata ?? {}),
        outputSchemaError: detail,
        outputSchemaObserved: true,
      },
    };
  }
  const message = `工具 ${toolName} 出参不符合 outputSchema 声明：${detail}`;
  return {
    ...result,
    data: null,
    success: false,
    status: ToolExecutionStatus.FAILURE,
    error: message,
    errorOutput: message,
    output: message,
    content: message,
    failureKind: 'tool_error',
    metadata: {
      ...(result.metadata ?? {}),
      outputSchemaError: detail,
      errorCode: TOOL_OUTPUT_SCHEMA_ERROR_CODE,
      errorName: 'ToolOutputSchemaError',
      errorReason: detail,
      remediation:
        '工具出参不符合声明的 outputSchema/outputJsonSchema；请检查工具实现或输入参数，勿将失败结果当作成功数据继续消费。',
    },
  };
}

export function validateToolOutputShape(
  tool: Pick<Tool, 'name' | 'outputSchema' | 'outputJsonSchema'>,
  result: ToolResult
): string | null {
  const schema = tool.outputSchema;
  const jsonSchema = tool.outputJsonSchema;

  // 载荷字段只看 `data`（主载荷）。B2-b（2026-09-30）已撤除 `result.data ?? result.result`
  // 的过渡回退：全仓再无"手写 ToolResult 且载荷在 result"的写入点。
  const payload = result.data;
  if (payload == null) return null;
  if (!schema && !jsonSchema) return null;

  if (schema) {
    let parsed: { success: boolean; error?: unknown };
    try {
      parsed = schema.safeParse(payload);
    } catch (error) {
      return `outputSchema 执行异常：${String(error)}`;
    }
    if (parsed.success) return null;
    // 不用状态词汇 `'unknown'` 作占位（`lint:state-ratchet` 只认已登记词汇，新增出现点须报备）
    if (parsed.error instanceof Error) return parsed.error.message;
    if (parsed.error != null) return String(parsed.error);
    return 'outputSchema 校验失败（未提供错误详情）';
  }

  let jsonError: string | null;
  try {
    jsonError = validateJsonSchemaValue(payload, jsonSchema, '$');
  } catch (error) {
    return `outputJsonSchema 执行异常：${String(error)}`;
  }
  return jsonError;
}
