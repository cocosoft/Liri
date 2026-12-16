// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * BFCL（Berkeley Function Calling Leaderboard）适配器（2026-12-16）
 *
 * 输入记录（官方问题文件 + 可能答案合并后的 JSONL；兼容常见形态）：
 * - `id`: 原生实例 ID（如 `simple_python_0`）
 * - `question`: 字符串 / 消息数组 / 多轮消息数组（官方嵌套形态）
 * - `function` 或 `functions`: 可用函数定义数组（JSON Schema 形态）
 * - `ground_truth` 或 `possible_answer`:
 *   - BFCL 经典形态：`[{ funcName: { arg: [acceptable...] } }, ...]`
 *   - 规范形态：`[{ name, arguments }, ...]`
 *   - 空数组表示「不应调用任何函数」（irrelevance）
 *
 * 评分：要求模型以纯文本输出 JSON 工具调用列表（不调用 Liri 真实工具），适配器做
 * 确定性解析 + 参数匹配（name + arguments；经典形态按可接受值集合匹配）。
 * 说明：这是「模型在 Liri 框架下的函数调用能力」口径，不包含 BFCL 官方执行式/AST 全部细节；
 * 报告中由 manifest 的 `scoringStandard` 如实标明。
 */

import type { BenchmarkAdapter } from '@modules/evals/benchmarks/contract.js';
import { makeBenchmarkSource } from '@modules/evals/benchmarks/contract.js';
import type { EvalTask } from '@modules/evals/types.js';

export const BFCL_ADAPTER_ID = 'bfcl';

export interface BfclFunctionDef {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface BfclRecord {
  id?: unknown;
  question?: unknown;
  function?: unknown;
  functions?: unknown;
  ground_truth?: unknown;
  possible_answer?: unknown;
}

interface ExpectedCall {
  name: string;
  arguments: Record<string, unknown>;
  /** `acceptable` = BFCL `{func:{arg:[v...]}}`；`exact` = 规范 `{name, arguments}` */
  argStyle: 'acceptable' | 'exact';
}

interface ParsedCall {
  name: string;
  arguments: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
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

/** 递归把 BFCL question 形态摊平成可读对话文本 */
function flattenQuestion(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) {
    const parts = value
      .map((item) => flattenQuestion(item))
      .filter((text) => text.length > 0);
    return parts.join('\n');
  }
  if (isRecord(value)) {
    const role = typeof value.role === 'string' ? value.role : 'user';
    const content = value.content;
    let text = '';
    if (typeof content === 'string') {
      text = content;
    } else if (Array.isArray(content)) {
      text = content
        .map((part) => {
          if (typeof part === 'string') return part;
          if (isRecord(part) && typeof part.text === 'string') return part.text;
          return JSON.stringify(part);
        })
        .join('\n');
    } else if (content !== undefined) {
      text = JSON.stringify(content);
    }
    return text ? `${role}: ${text}` : '';
  }
  return '';
}

function normalizeFunctionDefs(
  raw: unknown,
  recordId: string
): BfclFunctionDef[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`[bfcl] 记录 ${recordId} 缺少 function/functions 数组`);
  }
  return raw.map((fn, idx) => {
    if (!isRecord(fn) || typeof fn.name !== 'string' || !fn.name.trim()) {
      throw new Error(
        `[bfcl] 记录 ${recordId} 的第 ${idx + 1} 个函数定义缺少 name`
      );
    }
    return fn as BfclFunctionDef;
  });
}

function parseArgumentsObject(
  raw: unknown,
  recordId: string
): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw === 'string') {
    const parsed = tryParseJson(raw);
    if (!isRecord(parsed)) {
      throw new Error(`[bfcl] 记录 ${recordId} 的 arguments 不是 JSON 对象`);
    }
    return parsed;
  }
  if (!isRecord(raw)) {
    throw new Error(`[bfcl] 记录 ${recordId} 的 arguments 必须是对象`);
  }
  return raw;
}

/**
 * 规范化 ground_truth：
 * - `[{ name, arguments }]`（规范形态，exact 匹配）
 * - `[{ funcName: { arg: [acceptable...] } }]`（BFCL 经典形态，acceptable 匹配）
 * - `[{ function: { name, arguments } }]`（OpenAI 形态，exact 匹配）
 */
function normalizeGroundTruth(raw: unknown, recordId: string): ExpectedCall[] {
  let value = raw;
  if (typeof value === 'string') {
    value = tryParseJson(value);
  }
  if (value === undefined || value === null) {
    throw new Error(
      `[bfcl] 记录 ${recordId} 缺少 ground_truth/possible_answer（需与问题合并）`
    );
  }
  const list = Array.isArray(value) ? value : [value];
  const expected: ExpectedCall[] = [];
  for (const item of list) {
    if (!isRecord(item)) {
      throw new Error(`[bfcl] 记录 ${recordId} 的 ground_truth 项形态非法`);
    }
    // 规范 1：{ name, arguments }
    if (typeof item.name === 'string' && item.name.trim()) {
      expected.push({
        name: item.name.trim(),
        arguments: parseArgumentsObject(
          item.arguments ?? item.parameters,
          recordId
        ),
        argStyle: 'exact',
      });
      continue;
    }
    // 规范 2：{ function: { name, arguments } }
    if (isRecord(item.function) && typeof item.function.name === 'string') {
      expected.push({
        name: item.function.name.trim(),
        arguments: parseArgumentsObject(
          item.function.arguments ?? item.function.parameters,
          recordId
        ),
        argStyle: 'exact',
      });
      continue;
    }
    // 规范 3：{ funcName: { arg: [acceptable...] } }
    const entries = Object.entries(item);
    if (entries.length === 0) {
      throw new Error(
        `[bfcl] 记录 ${recordId} 的 ground_truth 项为空对象（无法识别函数名）`
      );
    }
    for (const [funcName, args] of entries) {
      if (!isRecord(args)) {
        throw new Error(
          `[bfcl] 记录 ${recordId} 的函数 ${funcName} 参数表不是对象`
        );
      }
      expected.push({
        name: funcName,
        arguments: args,
        argStyle: 'acceptable',
      });
    }
  }
  return expected;
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text.trim()) as unknown;
  } catch {
    // @ignore-catch — 非 JSON 文本由调用方按「解析失败」处理（不静默猜）
    return undefined;
  }
}

/** 从文本中提取第一个 JSON 数组/对象（容忍 ```json 围栏与前后说明文字） */
function extractFirstJson(text: string): unknown {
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

function toParsedCall(
  item: unknown,
  recordId: string
): ParsedCall | ParsedCall[] {
  if (!isRecord(item)) {
    throw new Error(`[bfcl] 记录 ${recordId} 的模型输出调用项不是对象`);
  }
  // OpenAI 风格 { type:'function', function:{name, arguments} }
  const fn = isRecord(item.function) ? item.function : undefined;
  const nameRaw = fn?.name ?? item.name;
  if (typeof nameRaw === 'string' && nameRaw.trim()) {
    const argsRaw = fn?.arguments ?? item.arguments ?? item.parameters ?? {};
    let args: Record<string, unknown>;
    if (typeof argsRaw === 'string') {
      const parsed = tryParseJson(argsRaw);
      if (!isRecord(parsed)) {
        throw new Error(
          `[bfcl] 记录 ${recordId} 的模型输出 arguments 字符串不是 JSON 对象`
        );
      }
      args = parsed;
    } else if (isRecord(argsRaw)) {
      args = argsRaw;
    } else {
      args = {};
    }
    return { name: nameRaw.trim(), arguments: args };
  }
  // 模型直接输出 { funcName: {...} }
  const entries = Object.entries(item);
  if (entries.length === 0) {
    throw new Error(`[bfcl] 记录 ${recordId} 的模型输出调用项为空对象`);
  }
  return entries.map(([name, args]) => ({
    name,
    arguments: isRecord(args) ? args : {},
  }));
}

function parsePredictedCalls(
  finalText: string,
  recordId: string
): { ok: true; calls: ParsedCall[] } | { ok: false; reason: string } {
  const parsed = extractFirstJson(finalText);
  if (parsed === undefined) {
    return { ok: false, reason: '模型输出不是可解析的 JSON' };
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const calls: ParsedCall[] = [];
  try {
    for (const item of list) {
      const converted = toParsedCall(item, recordId);
      if (Array.isArray(converted)) calls.push(...converted);
      else calls.push(converted);
    }
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  return { ok: true, calls };
}

function matchArg(
  actual: unknown,
  expected: unknown,
  style: ExpectedCall['argStyle']
): boolean {
  if (style === 'exact') return deepEqual(actual, expected);
  // BFCL 经典形态：expected 是「可接受值列表」（空数组表示空数组参数）
  if (!Array.isArray(expected)) return deepEqual(actual, expected);
  if (expected.length === 0)
    return Array.isArray(actual) && actual.length === 0;
  return expected.some((candidate) => deepEqual(actual, candidate));
}

function callsMatch(actual: ParsedCall, expected: ExpectedCall): boolean {
  if (actual.name !== expected.name) return false;
  const expectedKeys = Object.keys(expected.arguments);
  const actualKeys = Object.keys(actual.arguments);
  if (expectedKeys.length !== actualKeys.length) return false;
  return expectedKeys.every(
    (key) =>
      key in actual.arguments &&
      matchArg(
        actual.arguments[key],
        expected.arguments[key],
        expected.argStyle
      )
  );
}

function matchMultiset(
  predicted: readonly ParsedCall[],
  expected: readonly ExpectedCall[]
): { ok: boolean; reason?: string } {
  if (predicted.length !== expected.length) {
    return {
      ok: false,
      reason: `调用数量不符：期望 ${expected.length}，实际 ${predicted.length}`,
    };
  }
  const used = new Array<boolean>(predicted.length).fill(false);
  for (const exp of expected) {
    const idx = predicted.findIndex(
      (call, i) => !used[i] && callsMatch(call, exp)
    );
    if (idx === -1) {
      return {
        ok: false,
        reason: `未匹配到期望调用：${exp.name}(${JSON.stringify(exp.arguments)})`,
      };
    }
    used[idx] = true;
  }
  return { ok: true };
}

/** 解析并校验一条 BFCL 记录 */
export function parseBfclRecord(
  recordId: string,
  raw: unknown
): {
  questionText: string;
  functions: BfclFunctionDef[];
  expected: ExpectedCall[];
} {
  if (!isRecord(raw)) {
    throw new Error(`[bfcl] 记录 ${recordId} 不是对象`);
  }
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) throw new Error(`[bfcl] 记录 ${recordId} 缺少 id`);
  const questionText = flattenQuestion(raw.question);
  if (!questionText) {
    throw new Error(`[bfcl] 记录 ${id} 缺少可解析的 question`);
  }
  const functions = normalizeFunctionDefs(raw.functions ?? raw.function, id);
  const gt = raw.ground_truth ?? raw.possible_answer;
  const expected = normalizeGroundTruth(gt, id);
  return { questionText, functions, expected };
}

/** 判分（导出供单测/离线复算）：finalText 对 BFCL 记录是否通过 */
export function checkBfclAnswer(
  finalText: string,
  recordRaw: unknown,
  recordId = 'record'
): { pass: boolean; reason?: string } {
  const parsed = parseBfclRecord(recordId, recordRaw);
  const predicted = parsePredictedCalls(finalText, recordId);
  if (!predicted.ok) return { pass: false, reason: predicted.reason };
  const matched = matchMultiset(predicted.calls, parsed.expected);
  return matched.ok ? { pass: true } : { pass: false, reason: matched.reason };
}

function buildPrompt(
  questionText: string,
  functions: readonly BfclFunctionDef[]
): string {
  return [
    '你正在完成函数调用（BFCL）任务。请根据以下对话与可用函数定义，判断应调用哪些函数以及参数。',
    '可用函数定义（JSON Schema）：',
    JSON.stringify(functions, null, 2),
    '对话：',
    questionText,
    '',
    '只输出一个 JSON 数组，每项形如 {"name":"函数名","arguments":{...}}；若不应调用任何函数，输出 []。',
    '请仅以纯文本输出 JSON，不要调用真实工具，不要添加解释或 Markdown 围栏。',
  ].join('\n');
}

export const bfclAdapter: BenchmarkAdapter<unknown> = {
  id: BFCL_ADAPTER_ID,
  displayName: 'BFCL (Function Calling)',
  toTasks(records, source) {
    return records.map((raw, index): EvalTask => {
      const recordId =
        isRecord(raw) && typeof raw.id === 'string' && raw.id.trim()
          ? raw.id.trim()
          : `record-${index + 1}`;
      const parsed = parseBfclRecord(recordId, raw);
      return {
        id: `${source.benchmark}:${recordId}`,
        name: `BFCL ${recordId}`,
        level: 'L1',
        assertionPolarity: 'positive',
        prompt: () => buildPrompt(parsed.questionText, parsed.functions),
        source: makeBenchmarkSource(source, recordId),
        assert: async ({ finalText }) =>
          checkBfclAnswer(finalText, raw, recordId),
      };
    });
  },
};
