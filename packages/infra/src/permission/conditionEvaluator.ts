/**
 * 细粒度权限条件求值器（安全版）
 *
 * 历史实现直接 `eval(condition)`，规则文件被写入即成为宿主代码执行入口（issue #114）。
 * 本模块只接受 JSON 声明式条件，不执行任何 JavaScript：
 *
 * ```json
 * { "path": "input.command", "op": "includes", "value": "rm -rf" }
 * ```
 *
 * 也接受条件数组（AND 语义）。路径仅允许 `input.*` / `environment.*` / `resource.*`，
 * 禁止原型链相关段名；非法输入一律抛 `ConditionEvaluationError`，由调用方按 fail-closed 处理（继承规则行为）。
 */
import type { PermissionContext } from './Permission.js';
import { AppError, ErrorCategory, ErrorSeverity } from '../error';

export type ConditionOperator =
  | 'eq'
  | 'ne'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'in'
  | 'includes'
  | 'startsWith'
  | 'endsWith'
  | 'exists';

export interface DeclarativeCondition {
  path: string;
  op: ConditionOperator;
  value?: unknown;
  negate?: boolean;
}

export class ConditionEvaluationError extends AppError {
  constructor(message: string) {
    super(
      message,
      ErrorCategory.VALIDATION,
      ErrorSeverity.LOW,
      'CONDITION_EVALUATION_ERROR'
    );
    this.name = 'ConditionEvaluationError';
  }
}

const ALLOWED_ROOTS = new Set(['input', 'environment', 'resource']);
const ALLOWED_SEGMENTS = /^[A-Za-z0-9_-]+$/;
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const OPERATORS = new Set<ConditionOperator>([
  'eq',
  'ne',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
  'includes',
  'startsWith',
  'endsWith',
  'exists',
]);
const ALLOWED_CONDITION_KEYS = new Set(['path', 'op', 'value', 'negate']);

function resolvePath(context: PermissionContext, path: unknown): unknown {
  if (typeof path !== 'string' || path.length === 0) {
    throw new ConditionEvaluationError(
      'condition.path must be a non-empty string'
    );
  }
  const segments = path.split('.');
  if (segments.length < 2 || segments.length > 9) {
    throw new ConditionEvaluationError('condition.path depth is invalid');
  }
  const [root, ...rest] = segments;
  if (!ALLOWED_ROOTS.has(root)) {
    throw new ConditionEvaluationError(
      `condition.path root not allowed: ${root}`
    );
  }

  let current: unknown = (context as unknown as Record<string, unknown>)[root];
  for (const segment of rest) {
    if (!ALLOWED_SEGMENTS.test(segment) || FORBIDDEN_SEGMENTS.has(segment)) {
      throw new ConditionEvaluationError('condition.path segment not allowed');
    }
    if (current === null || typeof current !== 'object') return undefined;
    if (!Object.prototype.hasOwnProperty.call(current, segment)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function validateCondition(value: unknown): DeclarativeCondition {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ConditionEvaluationError('condition item must be an object');
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_CONDITION_KEYS.has(key)) {
      throw new ConditionEvaluationError(`condition key not allowed: ${key}`);
    }
  }
  if (typeof record['path'] !== 'string' || record['path'].length === 0) {
    throw new ConditionEvaluationError(
      'condition.path must be a non-empty string'
    );
  }
  if (
    typeof record['op'] !== 'string' ||
    !OPERATORS.has(record['op'] as ConditionOperator)
  ) {
    throw new ConditionEvaluationError('condition.op not allowed');
  }
  if (record['negate'] !== undefined && typeof record['negate'] !== 'boolean') {
    throw new ConditionEvaluationError('condition.negate must be boolean');
  }
  return {
    path: record['path'],
    op: record['op'] as ConditionOperator,
    value: record['value'],
    negate: record['negate'] as boolean | undefined,
  };
}

function evaluateOperator(
  condition: DeclarativeCondition,
  actual: unknown
): boolean {
  const expected = condition.value;
  switch (condition.op) {
    case 'eq':
      return actual === expected;
    case 'ne':
      return actual !== expected;
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const comparable =
        (typeof actual === 'number' && typeof expected === 'number') ||
        (typeof actual === 'string' && typeof expected === 'string');
      if (!comparable) return false;
      const left = actual as number | string;
      const right = expected as number | string;
      if (condition.op === 'gt') return left > right;
      if (condition.op === 'gte') return left >= right;
      if (condition.op === 'lt') return left < right;
      return left <= right;
    }
    case 'in':
      if (!Array.isArray(expected)) {
        throw new ConditionEvaluationError(
          'condition.value must be an array for op=in'
        );
      }
      return (expected as unknown[]).includes(actual);
    case 'includes':
      if (typeof actual === 'string') {
        if (typeof expected !== 'string') {
          throw new ConditionEvaluationError(
            'condition.value must be string for string includes'
          );
        }
        return actual.includes(expected);
      }
      if (Array.isArray(actual)) {
        return (actual as unknown[]).includes(expected);
      }
      return false;
    case 'startsWith':
      return (
        typeof actual === 'string' &&
        typeof expected === 'string' &&
        actual.startsWith(expected)
      );
    case 'endsWith':
      return (
        typeof actual === 'string' &&
        typeof expected === 'string' &&
        actual.endsWith(expected)
      );
    case 'exists':
      return actual !== undefined && actual !== null;
  }
}

function evaluateOne(
  condition: DeclarativeCondition,
  context: PermissionContext
): boolean {
  const actual = resolvePath(context, condition.path);
  const result = evaluateOperator(condition, actual);
  return condition.negate === true ? !result : result;
}

/**
 * 求值声明式权限条件；解析/结构/操作符非法时抛 `ConditionEvaluationError`。
 */
export function evaluatePermissionCondition(
  condition: string,
  context: PermissionContext
): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(condition);
  } catch {
    throw new ConditionEvaluationError('condition must be valid JSON');
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  if (items.length === 0) {
    throw new ConditionEvaluationError('condition array must not be empty');
  }
  return items.every((item) => evaluateOne(validateCondition(item), context));
}
