/**
 * 工作流步骤输出契约（#1620，2026-12-30 下沉 shared 供 workflow/service 共用）
 *
 * 纯函数、零依赖的 JSON Schema 子集校验：
 * - 支持关键字：type / properties / required / items / enum / minimum / maximum /
 *   minLength / maxLength / minItems / maxItems / additionalProperties / description；
 * - 未支持的字段/类型在静态校验阶段 fail-loud（避免拼写错误静默失效）。
 */

/** 输出契约支持的 JSON Schema 子集类型（#1620） */
export type WorkflowOutputSchemaType =
  | 'object'
  | 'array'
  | 'string'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'null';

/**
 * 步骤输出契约（#1620，JSON Schema 子集）。
 * 只校验该步骤每次调用返回的 `output`（forEach 时逐项校验）。
 */
export interface WorkflowOutputSchema {
  type?: WorkflowOutputSchemaType | WorkflowOutputSchemaType[];
  properties?: Record<string, WorkflowOutputSchema>;
  required?: string[];
  items?: WorkflowOutputSchema;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  additionalProperties?: boolean | WorkflowOutputSchema;
  description?: string;
}

const SUPPORTED_TYPES: ReadonlySet<string> = new Set([
  'object',
  'array',
  'string',
  'number',
  'integer',
  'boolean',
  'null',
]);

const ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'type',
  'properties',
  'required',
  'items',
  'enum',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'additionalProperties',
  'description',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function describeType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function matchesType(value: unknown, type: WorkflowOutputSchemaType): boolean {
  switch (type) {
    case 'object':
      return isPlainObject(value);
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
  }
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => jsonEqual(v, b[i]));
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const ra = a as Record<string, unknown>;
    const rb = b as Record<string, unknown>;
    const ka = Object.keys(ra);
    const kb = Object.keys(rb);
    return (
      ka.length === kb.length &&
      ka.every(
        (k) =>
          Object.prototype.hasOwnProperty.call(rb, k) && jsonEqual(ra[k], rb[k])
      )
    );
  }
  return false;
}

/** 静态校验 outputSchema 定义；返回全部错误（不短路） */
export function validateWorkflowOutputSchemaDefinition(
  schema: unknown,
  path = 'outputSchema'
): string[] {
  const errors: string[] = [];
  if (!isPlainObject(schema)) {
    return [`${path} 必须是对象`];
  }
  for (const key of Object.keys(schema)) {
    if (!ALLOWED_KEYS.has(key)) {
      errors.push(`${path} 含未知字段: ${key}`);
    }
  }

  if (schema.type !== undefined) {
    const rawTypes = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (rawTypes.length === 0) {
      errors.push(`${path}.type 不能为空`);
    } else {
      for (const t of rawTypes) {
        if (typeof t !== 'string' || !SUPPORTED_TYPES.has(t)) {
          errors.push(`${path}.type 非法: ${String(t)}`);
        }
      }
    }
  }
  if (schema.properties !== undefined) {
    if (!isPlainObject(schema.properties)) {
      errors.push(`${path}.properties 必须是对象`);
    } else {
      for (const [key, sub] of Object.entries(schema.properties)) {
        errors.push(
          ...validateWorkflowOutputSchemaDefinition(
            sub,
            `${path}.properties.${key}`
          )
        );
      }
    }
  }
  if (schema.required !== undefined) {
    if (
      !Array.isArray(schema.required) ||
      schema.required.some(
        (key) => typeof key !== 'string' || key.trim().length === 0
      )
    ) {
      errors.push(`${path}.required 必须是非空字符串数组`);
    }
  }
  if (schema.items !== undefined) {
    errors.push(
      ...validateWorkflowOutputSchemaDefinition(schema.items, `${path}.items`)
    );
  }
  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum) || schema.enum.length === 0) {
      errors.push(`${path}.enum 必须是非空数组`);
    }
  }
  for (const key of ['minimum', 'maximum'] as const) {
    if (
      schema[key] !== undefined &&
      (typeof schema[key] !== 'number' || !Number.isFinite(schema[key]))
    ) {
      errors.push(`${path}.${key} 必须是有限数字`);
    }
  }
  for (const key of [
    'minLength',
    'maxLength',
    'minItems',
    'maxItems',
  ] as const) {
    if (
      schema[key] !== undefined &&
      (!Number.isInteger(schema[key]) || (schema[key] as number) < 0)
    ) {
      errors.push(`${path}.${key} 必须是非负整数`);
    }
  }
  if (schema.additionalProperties !== undefined) {
    if (typeof schema.additionalProperties !== 'boolean') {
      errors.push(
        ...validateWorkflowOutputSchemaDefinition(
          schema.additionalProperties,
          `${path}.additionalProperties`
        )
      );
    }
  }
  return errors;
}

/** 校验一次步骤 output 值；合规返回 null，否则返回首个违规详情 */
export function validateWorkflowOutputValue(
  schema: WorkflowOutputSchema,
  value: unknown,
  path = 'output'
): string | null {
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matchesType(value, t))) {
      return `${path}: expected ${types.join(' | ')}, got ${describeType(value)}`;
    }
  }

  if (
    schema.enum !== undefined &&
    !schema.enum.some((expected) => jsonEqual(expected, value))
  ) {
    return `${path}: must be one of ${JSON.stringify(schema.enum)}`;
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      return `${path}: must be >= ${schema.minimum}`;
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      return `${path}: must be <= ${schema.maximum}`;
    }
  }

  if (typeof value === 'string') {
    if (
      typeof schema.minLength === 'number' &&
      value.length < schema.minLength
    ) {
      return `${path}: must have length >= ${schema.minLength}`;
    }
    if (
      typeof schema.maxLength === 'number' &&
      value.length > schema.maxLength
    ) {
      return `${path}: must have length <= ${schema.maxLength}`;
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      return `${path}: must have length >= ${schema.minItems}`;
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      return `${path}: must have length <= ${schema.maxItems}`;
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        const detail = validateWorkflowOutputValue(
          schema.items,
          value[i],
          `${path}[${i}]`
        );
        if (detail) return detail;
      }
    }
  }

  if (isPlainObject(value)) {
    if (schema.required) {
      for (const key of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) {
          return `${path}: missing required property "${key}"`;
        }
      }
    }
    if (schema.properties) {
      for (const [key, sub] of Object.entries(schema.properties)) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
        const detail = validateWorkflowOutputValue(
          sub,
          value[key],
          `${path}.${key}`
        );
        if (detail) return detail;
      }
    }
    if (schema.additionalProperties !== undefined) {
      const declared = new Set(Object.keys(schema.properties ?? {}));
      for (const [key, extraValue] of Object.entries(value)) {
        if (declared.has(key)) continue;
        if (schema.additionalProperties === false) {
          return `${path}: unexpected property "${key}"`;
        }
        if (isPlainObject(schema.additionalProperties)) {
          const detail = validateWorkflowOutputValue(
            schema.additionalProperties,
            extraValue,
            `${path}.${key}`
          );
          if (detail) return detail;
        }
      }
    }
  }

  return null;
}
