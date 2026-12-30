/**
 * Schema 运行时校验（从 SchemaLoader 拆出）：必填/类型/值域/主键。
 */
import type { ValidationResult } from '@openliri/infra/common/types';
import type { EntitySchema, FieldDef, RecordSchema } from './SchemaLoader';

/** 值域校验（enum / regex / range），通过返回 null */
export function checkValueDomain(value: unknown, def: FieldDef): string | null {
  if (def.enum && def.enum.length > 0) {
    if (!def.enum.includes(String(value))) {
      return `值域校验失败，必须属于: ${def.enum.join(' | ')}`;
    }
  }
  if (def.regex && typeof value === 'string') {
    try {
      if (!new RegExp(def.regex).test(value)) {
        return `正则校验失败，格式需匹配: ${def.regex}（实际值: ${value.slice(0, 40)}）`;
      }
    } catch {
      // @ignore-catch — schema 定义的正则非法时转为可读校验错误返回
      return `schema 定义的正则无效: ${def.regex}`;
    }
  }
  if (def.range && typeof value === 'number') {
    if (def.range.min !== undefined && value < def.range.min) {
      return `超出范围下限，最小 ${def.range.min}`;
    }
    if (def.range.max !== undefined && value > def.range.max) {
      return `超出范围上限，最大 ${def.range.max}`;
    }
  }
  return null;
}

export function checkType(value: unknown, expected: string): boolean {
  switch (expected) {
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
    case 'date':
      if (value instanceof Date) {
        return !Number.isNaN(value.getTime());
      }
      return typeof value === 'string' && !Number.isNaN(Date.parse(value));
    default:
      return true;
  }
}

/** 校验记录类型 schema（必填+类型+值域+主键非空） */
function isMissingRequired(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === 'string' && value.trim() === '')
  );
}

export function validateRecordSchema(
  schema: RecordSchema,
  data: Record<string, unknown>
): ValidationResult {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { valid: false, errors: ['record schema 定义非法'] };
  }
  const schemaType = typeof schema.type === 'string' ? schema.type : 'record';
  const fieldsRaw = (schema as unknown as { fields?: unknown }).fields;
  if (!fieldsRaw || typeof fieldsRaw !== 'object' || Array.isArray(fieldsRaw)) {
    return { valid: false, errors: [`${schemaType}: fields 定义非法`] };
  }
  if (typeof schema.primaryKey !== 'string') {
    return { valid: false, errors: [`${schemaType}: primaryKey 定义非法`] };
  }
  const fields = fieldsRaw as Record<string, unknown>;
  const pkRaw = fields[schema.primaryKey];
  if (!pkRaw || typeof pkRaw !== 'object' || Array.isArray(pkRaw)) {
    return {
      valid: false,
      errors: [
        `${schemaType}: primaryKey "${schema.primaryKey}" 未在 fields 中定义或字段定义非法`,
      ],
    };
  }

  const errors: string[] = [];
  const safeData =
    data && typeof data === 'object' && !Array.isArray(data)
      ? data
      : ({} as Record<string, unknown>);
  for (const [fieldName, rawDef] of Object.entries(fields)) {
    if (!rawDef || typeof rawDef !== 'object' || Array.isArray(rawDef)) {
      errors.push(`${schemaType}.${fieldName}: 字段定义非法`);
      continue;
    }
    const fieldDef = rawDef as FieldDef;
    const value = safeData[fieldName];
    const required = fieldDef.required || fieldName === schema.primaryKey;
    if (required && isMissingRequired(value)) {
      errors.push(`${schemaType}.${fieldName}: 必填字段缺失`);
      continue;
    }
    if (value !== undefined && value !== null) {
      if (!checkType(value, fieldDef.type)) {
        errors.push(
          `${schemaType}.${fieldName}: 类型不匹配，期望 ${fieldDef.type}`
        );
        continue;
      }
      const domainError = checkValueDomain(value, fieldDef);
      if (domainError) {
        errors.push(`${schemaType}.${fieldName}: ${domainError}`);
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

/** 校验实体类型 schema */
export function validateEntitySchema(
  kind: string,
  data: Record<string, unknown>,
  entityMap: Map<string, EntitySchema>
): ValidationResult {
  const schema = entityMap.get(kind);
  if (!schema) {
    return { valid: false, errors: [`未知实体类型: ${kind}`] };
  }
  if (typeof schema !== 'object' || Array.isArray(schema)) {
    return { valid: false, errors: [`${kind}: schema 定义非法`] };
  }
  const fieldsRaw = (schema as unknown as { fields?: unknown }).fields;
  if (!fieldsRaw || typeof fieldsRaw !== 'object' || Array.isArray(fieldsRaw)) {
    return { valid: false, errors: [`${kind}: fields 定义非法`] };
  }

  const errors: string[] = [];
  const safeData =
    data && typeof data === 'object' && !Array.isArray(data)
      ? data
      : ({} as Record<string, unknown>);
  for (const [fieldName, rawDef] of Object.entries(
    fieldsRaw as Record<string, unknown>
  )) {
    if (!rawDef || typeof rawDef !== 'object' || Array.isArray(rawDef)) {
      errors.push(`${kind}.${fieldName}: 字段定义非法`);
      continue;
    }
    const fieldDef = rawDef as FieldDef;
    const value = safeData[fieldName];
    if (fieldDef.required && isMissingRequired(value)) {
      errors.push(`${kind}.${fieldName}: 必填字段缺失`);
      continue;
    }
    if (value !== undefined && value !== null) {
      if (!checkType(value, fieldDef.type)) {
        errors.push(`${kind}.${fieldName}: 类型不匹配，期望 ${fieldDef.type}`);
        continue;
      }
      const domainError = checkValueDomain(value, fieldDef);
      if (domainError) {
        errors.push(`${kind}.${fieldName}: ${domainError}`);
      }
    }
  }

  return { valid: errors.length === 0, errors };
}
