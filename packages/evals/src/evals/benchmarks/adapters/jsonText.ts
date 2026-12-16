// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 外部基准适配器共享的 JSON 文本工具（2026-12-16）
 *
 * 由来（CS01 归一化）：BFCL 适配器原本内联了「严格深比较 / 容错 JSON 解析 / 从自由文本
 * 提取首个 JSON」三件套；τ-bench 适配器需要同语义实现 ⇒ 抽到此处单一实现，两个适配器共用。
 */

/** 是否为普通对象（排除 null 与数组） */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 严格深比较（对象键集必须一致；数组按下标逐项比较） */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
  }
  if (isRecord(a) && isRecord(b)) {
    const ak = Object.keys(a);
    const bk = Object.keys(b);
    if (ak.length !== bk.length) return false;
    return ak.every((k) => k in b && deepEqual(a[k], b[k]));
  }
  return false;
}

/** 尝试解析 JSON；失败返回 `undefined`（由调用方按「解析失败」处理，不静默猜） */
export function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text.trim()) as unknown;
  } catch {
    // @ignore-catch — 非 JSON 文本由调用方按「解析失败」处理（不静默猜）
    return undefined;
  }
}

/** 从文本中提取第一个 JSON 数组/对象（容忍 ```json 围栏与前后说明文字） */
export function extractFirstJson(text: string): unknown {
  const stripped = text
    .replace(/```(?:json)?/gi, '')
    .replace(/```/g, '')
    .trim();
  const direct = tryParseJson(stripped);
  if (direct !== undefined) return direct;

  const startIdx = (() => {
    const arr = stripped.indexOf('[');
    const obj = stripped.indexOf('{');
    if (arr === -1) return obj;
    if (obj === -1) return arr;
    return Math.min(arr, obj);
  })();
  if (startIdx === -1) return undefined;

  const open = stripped[startIdx];
  const close = open === '[' ? ']' : '}';
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startIdx; i < stripped.length; i++) {
    const ch = stripped[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === open) {
      depth++;
    } else if (ch === close) {
      depth--;
      if (depth === 0) {
        return tryParseJson(stripped.slice(startIdx, i + 1));
      }
    }
  }
  return undefined;
}
