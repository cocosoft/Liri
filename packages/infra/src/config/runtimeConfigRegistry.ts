/**
 * 类型化运行时配置注册表 + 单一 accessor（CFG-1，2027-01-02）。
 *
 * 目标（`.trae/specs/core-skeleton-hardening-config-env-20270101.md` §3）：
 * - 每个运行时配置 key 有 owner / 类型 / 默认值 / env 映射 / 优先级 / 是否热更新 / 敏感级别；
 * - 业务读取统一走 `getRuntimeConfig`（未登记 key fail-closed；非法值 fail-closed）；
 * - secret 不进普通 config snapshot / 日志（快照脱敏）。
 *
 * 边界（如实）：本切片先覆盖已迁移的运行时 key（Embedding 熔断 / DSH 兼容开关）；
 * YAML layer/profile 合并仍由 `ConfigManager` 负责，后续按 CFG-2 分批迁移。
 */

import { AppError, ErrorCategory, ErrorSeverity } from '../error/types.js';

import type { RuntimeConfigKeyDefinition } from './runtimeConfigTypes.js';
import { RUNTIME_CONFIG_DEFINITIONS } from './runtimeConfigDefinitions/index.js';

export type {
  RuntimeConfigKeyDefinition,
  RuntimeConfigValueType,
} from './runtimeConfigTypes.js';
export { RUNTIME_CONFIG_DEFINITIONS };

const DEFINITIONS_BY_KEY = new Map<string, RuntimeConfigKeyDefinition>(
  RUNTIME_CONFIG_DEFINITIONS.map((def) => [def.key, def])
);

const RUNTIME_CONFIG_TRUTHY_VALUES = new Set(['true', '1', 'yes', 'on']);
const RUNTIME_CONFIG_FALSY_VALUES = new Set(['false', '0', 'no', 'off']);

function invalidConfig(
  def: RuntimeConfigKeyDefinition,
  raw: string,
  detail: string
): AppError {
  return new AppError(
    `运行时配置无效 [${def.key}]（env ${def.envVar}）：${detail}`,
    ErrorCategory.VALIDATION,
    ErrorSeverity.HIGH,
    'CONFIG_INVALID',
    { key: def.key, envVar: def.envVar, raw, detail }
  );
}

function parseBoolean(def: RuntimeConfigKeyDefinition, raw: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (RUNTIME_CONFIG_TRUTHY_VALUES.has(normalized)) return true;
  if (RUNTIME_CONFIG_FALSY_VALUES.has(normalized)) return false;
  throw invalidConfig(def, raw, '布尔值仅接受 true/1/yes/on 或 false/0/no/off');
}

function parseNumber(def: RuntimeConfigKeyDefinition, raw: string): number {
  const trimmed = raw.trim();
  const parsed = Number(trimmed);
  if (trimmed === '' || !Number.isFinite(parsed)) {
    throw invalidConfig(def, raw, '不是合法数字');
  }
  if (def.integer && !Number.isInteger(parsed)) {
    throw invalidConfig(def, raw, '必须为整数');
  }
  if (def.min !== undefined && parsed < def.min) {
    throw invalidConfig(def, raw, `不得小于 ${def.min}`);
  }
  if (def.max !== undefined && parsed > def.max) {
    throw invalidConfig(def, raw, `不得大于 ${def.max}`);
  }
  return parsed;
}

function parseEnum(def: RuntimeConfigKeyDefinition, raw: string): string {
  const normalized = raw.trim();
  const mapped = def.envValueMap?.[normalized.toLowerCase()] ?? normalized;
  if (!def.enumValues || !def.enumValues.includes(mapped)) {
    throw invalidConfig(
      def,
      raw,
      `取值必须为 ${def.enumValues?.join(' | ') ?? '(未声明枚举)'} 之一`
    );
  }
  return mapped;
}

function parseValue(
  def: RuntimeConfigKeyDefinition,
  raw: string
): string | number | boolean {
  switch (def.type) {
    case 'string':
      return def.secret ? raw : raw.trim();
    case 'number':
      return parseNumber(def, raw);
    case 'boolean':
      return parseBoolean(def, raw);
    case 'enum':
      return parseEnum(def, raw);
  }
}

function resolveDefault(
  def: RuntimeConfigKeyDefinition
): string | number | boolean {
  switch (def.type) {
    case 'number':
      return parseNumber(def, String(def.defaultValue));
    case 'boolean':
      return def.defaultValue === true;
    case 'enum': {
      const value = String(def.defaultValue);
      if (!def.enumValues?.includes(value)) {
        throw invalidConfig(def, value, '默认值不在枚举范围内');
      }
      return value;
    }
    case 'string':
      return String(def.defaultValue);
  }
}

export interface RuntimeConfigReadOptions {
  /** 环境变量来源（默认 process.env） */
  env?: NodeJS.ProcessEnv;
  /** 显式运行时覆盖（最高优先级，通常仅测试/诊断注入） */
  overrides?: Readonly<Record<string, string>>;
}

/** 获取已登记定义（未登记 ⇒ undefined） */
export function getRuntimeConfigDefinition(
  key: string
): RuntimeConfigKeyDefinition | undefined {
  return DEFINITIONS_BY_KEY.get(key);
}

/** 列出全部已登记定义 */
export function listRuntimeConfigDefinitions(): readonly RuntimeConfigKeyDefinition[] {
  return RUNTIME_CONFIG_DEFINITIONS;
}

/**
 * 读取已登记运行时配置（唯一 accessor）。
 *
 * 优先级：`overrides > env > default`；未登记 key / 非法值一律抛错（fail-closed）。
 */
export function getRuntimeConfig<T = string | number | boolean>(
  key: string,
  options: RuntimeConfigReadOptions = {}
): T {
  const def = DEFINITIONS_BY_KEY.get(key);
  if (!def) {
    throw new AppError(
      `未登记的运行时配置 key：${key}`,
      ErrorCategory.VALIDATION,
      ErrorSeverity.HIGH,
      'CONFIG_KEY_UNREGISTERED',
      { key }
    );
  }

  const overrides = options.overrides;
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, key)) {
    const overrideRaw = overrides[key];
    if (overrideRaw === undefined) {
      return resolveDefault(def) as T;
    }
    return parseValue(def, String(overrideRaw)) as T;
  }

  const env = options.env ?? process.env;
  const raw = env[def.envVar];
  if (raw === undefined) {
    return resolveDefault(def) as T;
  }
  // 空/纯空白 env 视为未设置（与既往 `configManager.env(key,'')` 回退默认语义一致）
  if (raw.trim() === '') {
    if (def.type === 'enum' && def.envValueMap && '' in def.envValueMap) {
      return parseEnum(def, raw) as T;
    }
    return resolveDefault(def) as T;
  }
  return parseValue(def, raw) as T;
}

/** 运行时配置快照（诊断用；secret 值脱敏，不含原始凭据） */
export function getRuntimeConfigRegistrySnapshot(
  options: RuntimeConfigReadOptions = {}
): {
  generatedAt: number;
  values: Record<string, string | number | boolean>;
  definitions: readonly RuntimeConfigKeyDefinition[];
} {
  const values: Record<string, string | number | boolean> = {};
  for (const def of RUNTIME_CONFIG_DEFINITIONS) {
    const value = getRuntimeConfig(def.key, options);
    values[def.key] = def.secret ? '***' : value;
  }
  return {
    generatedAt: Date.now(),
    values,
    definitions: RUNTIME_CONFIG_DEFINITIONS,
  };
}

/** 测试辅助：判断某个 env 名是否已登记（门禁/诊断复用） */
export function isRegisteredRuntimeConfigEnvVar(envVar: string): boolean {
  return RUNTIME_CONFIG_DEFINITIONS.some((def) => def.envVar === envVar);
}
