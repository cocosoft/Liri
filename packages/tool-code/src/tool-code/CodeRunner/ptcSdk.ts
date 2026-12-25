/**
 * PTC SDK 声明块生成（Phase 1）
 *
 * 输入是本轮工具面（wire-safe 名）的 `ToolSchema[]`；输出确定性 TypeScript 声明。
 * P0 先作为可复用纯函数（后续 P1 prompt 旁路段接入）；同一输入必须字节级一致。
 */

import { PTC_EXCLUDED_TOOL_NAMES, resolvePtcToolNames } from './ptcProtocol';

export interface PtcSdkToolSchema {
  name: string;
  description?: string;
  input_schema: {
    type: 'object';
    properties: Record<string, Record<string, unknown>>;
    required?: string[];
  };
}

export interface BuildPtcSdkOptions {
  /** 总字符上限（默认 20000）；超限截断并标注 */
  maxChars?: number;
}

const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function propertyKey(key: string): string {
  return IDENT_RE.test(key) ? key : JSON.stringify(key);
}

function schemaType(prop: Record<string, unknown>): string {
  const enumValues = Array.isArray(prop.enum) ? prop.enum : undefined;
  if (enumValues && enumValues.length > 0) {
    const hasNonString = enumValues.some((v) => typeof v !== 'string');
    if (!hasNonString) {
      return enumValues
        .map(
          (v) => `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
        )
        .join(' | ');
    }
  }
  const type = prop.type;
  const first = Array.isArray(type) ? type[0] : type;
  switch (first) {
    case 'string':
      return 'string';
    case 'number':
    case 'integer':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'array': {
      const items = prop.items as Record<string, unknown> | undefined;
      return items ? `${schemaType(items)}[]` : 'unknown[]';
    }
    case 'object':
      return 'Record<string, unknown>';
    default:
      return 'unknown';
  }
}

function renderArgs(schema: PtcSdkToolSchema): string | null {
  const props = schema.input_schema?.properties ?? {};
  const required = new Set(schema.input_schema?.required ?? []);
  const keys = Object.keys(props);
  if (keys.length === 0) return null;
  const fields = keys.map((key) => {
    const optional = required.has(key) ? '' : '?';
    return `${propertyKey(key)}${optional}: ${schemaType(props[key] ?? {})}`;
  });
  return `{ ${fields.join('; ')} }`;
}

function renderTool(schema: PtcSdkToolSchema): string {
  const args = renderArgs(schema);
  const fn = args ? `(args: ${args})` : '(args?: Record<string, never>)';
  return `${propertyKey(schema.name)}: ${fn} => Promise<unknown>;`;
}

/**
 * 生成 SDK 声明块。PTC 排除工具（自身/交互/发现入口）不进入声明。
 */
export function buildPtcSdkBlock(
  schemas: readonly PtcSdkToolSchema[],
  options: BuildPtcSdkOptions = {}
): string {
  const maxChars = Math.max(1, options.maxChars ?? 20_000);
  const pinned = new Set(resolvePtcToolNames(schemas.map((s) => s.name)));
  const entries = schemas
    .filter((s) => pinned.has(s.name))
    .map((s) => renderTool(s));
  const body = entries.length > 0 ? entries.join('\n') : '';
  const full =
    (body
      ? `declare const tools: {\n${body}\n};`
      : 'declare const tools: {};') +
    '\n' +
    'declare function inspect(...values: unknown[]): void;';
  if (full.length <= maxChars) return full;
  const marker = '\n// ... truncated';
  const budget = Math.max(0, maxChars - marker.length);
  return full.slice(0, budget) + marker;
}

/** 供调用方预热/调试：判断某工具是否在 PTC 声明面内 */
export function isPtcDeclarableTool(name: string): boolean {
  return !PTC_EXCLUDED_TOOL_NAMES.has(name);
}
