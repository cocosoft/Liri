// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * GAIA（General AI Assistants Benchmark）适配器（2026-12-16）
 *
 * 输入记录（官方 GAIA JSONL 常见字段，兼容大小写/下划线变体）：
 * - `task_id`（或 `id`）
 * - `Question`（或 `question`）
 * - `Final answer`（或 `final_answer` / `answer`）
 * - `Level`（或 `level`，可选，1/2/3）
 * - `file_name`（可选，附件名）
 *
 * 评分：确定性 normalized exact match（大小写/冠词/标点/空白归一；数值容差；是/否；列表集合比较）。
 * 分数口径对齐官方 quasi-exact 的**三段分**（X1，2026-12-17）：
 * `exact ⇒ 1` / 判分模型判语义等价 ⇒ `0.5` / 其余 ⇒ `0`。
 * ⚠️ 官方 GAIA 的 0.5 段由 LLM 判分产生；本适配器**不内置**判分模型，须由调用方注入
 * `judge`（未注入 ⇒ 只做确定性判分，等价段永远拿不到分），报告中 `scoringStandard`
 * 由 manifest 如实标明（`gaia-normalized-exact-match` / `gaia-quasi-exact-judged`）。
 */

import type { BenchmarkAdapter } from '@modules/evals/benchmarks/contract.js';
import { makeBenchmarkSource } from '@modules/evals/benchmarks/contract.js';
import type { EvalTask } from '@modules/evals/types.js';
import { isRecord } from './jsonText.js';

export const GAIA_ADAPTER_ID = 'gaia';

export interface GaiaRecord {
  task_id?: unknown;
  id?: unknown;
  Question?: unknown;
  question?: unknown;
  'Final answer'?: unknown;
  final_answer?: unknown;
  answer?: unknown;
  Level?: unknown;
  level?: unknown;
  file_name?: unknown;
}

function normalizeGaiaText(raw: string): string {
  let s = raw.trim().toLowerCase();
  s = s.replace(/^\s*(final\s+)?answer\s*[:：]\s*/i, '');
  s = s.replace(/["'`]/g, '');
  // 千分位逗号（1,234 → 1234）先处理，避免下文把数字拆开
  s = s.replace(/(\d),(?=\d)/g, '$1');
  // 小数点在标点归一化前暂存（否则 3.14 → "3 14" 数值判分失效）
  s = s.replace(/(\d)\.(?=\d)/g, '$1\u0002');
  // 负号同理暂存（避免 -5 → "5"）
  s = s.replace(/(^|\s)-(?=\d)/g, '$1\u0003');
  s = s.replace(/\b(a|an|the)\b/g, ' ');
  s = s.replace(/[.,;:!?()[\]{}<>/|\\-]+/g, ' ');
  s = s.replace(/\u0002/g, '.').replace(/\u0003/g, '-');
  return s.replace(/\s+/g, ' ').trim();
}

function parseNumber(text: string): number | undefined {
  if (!/^[-+]?\d+(?:\.\d+)?%?$/.test(text)) return undefined;
  const percent = text.endsWith('%');
  const n = Number(percent ? text.slice(0, -1) : text);
  return Number.isFinite(n) ? n : undefined;
}

function normalizeBoolean(text: string): string {
  if (['true', 'yes', 'y', '1'].includes(text)) return 'yes';
  if (['false', 'no', 'n', '0'].includes(text)) return 'no';
  return text;
}

function splitListItems(raw: string): string[] {
  return raw
    .split(/[,;]/)
    .map((part) => normalizeGaiaText(part))
    .filter((part) => part.length > 0);
}

/**
 * GAIA 确定性答案判分（导出供单测/离线复算）。
 *
 * 顺序：归一化文本等值 → 数值容差（相对 1e-4）→ 布尔同义（yes/no）→ 列表集合比较。
 */
export function scoreGaiaAnswer(
  predicted: string,
  groundTruth: string
): { pass: boolean; reason?: string } {
  const expectedRaw = groundTruth.trim();
  const actualRaw = predicted.trim();
  if (!actualRaw) {
    return { pass: false, reason: '模型输出为空' };
  }
  const expected = normalizeGaiaText(expectedRaw);
  const actual = normalizeGaiaText(actualRaw);
  if (actual === expected) return { pass: true };

  const expectedBool = normalizeBoolean(expected);
  const actualBool = normalizeBoolean(actual);
  if (expectedBool !== expected && expectedBool === actualBool) {
    return { pass: true };
  }

  const expectedNum = parseNumber(expected);
  const actualNum = parseNumber(actual);
  if (
    expectedNum !== undefined &&
    actualNum !== undefined &&
    Math.abs(expectedNum - actualNum) <=
      Math.max(
        1e-6,
        1e-4 * Math.max(Math.abs(expectedNum), Math.abs(actualNum))
      )
  ) {
    return { pass: true };
  }

  const expectedList = splitListItems(expectedRaw);
  const actualList = splitListItems(actualRaw);
  if (expectedList.length > 1 && actualList.length === expectedList.length) {
    const a = [...actualList].sort();
    const b = [...expectedList].sort();
    if (a.every((item, idx) => item === b[idx])) return { pass: true };
  }

  return {
    pass: false,
    reason: `答案不匹配：期望 "${expectedRaw.slice(0, 120)}"，实际 "${actualRaw.slice(0, 120)}"`,
  };
}

function nonEmptyText(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

/** 解析并校验一条 GAIA 记录 */
export function parseGaiaRecord(
  recordIndex: number,
  raw: unknown
): {
  taskId: string;
  question: string;
  answer: string;
  level?: string;
  fileName?: string;
} {
  if (!isRecord(raw)) {
    throw new Error(`[gaia] 第 ${recordIndex + 1} 条记录不是对象`);
  }
  const taskId = nonEmptyText(raw.task_id ?? raw.id);
  if (!taskId) {
    throw new Error(`[gaia] 第 ${recordIndex + 1} 条记录缺少 task_id/id`);
  }
  const question = nonEmptyText(raw.Question ?? raw.question);
  if (!question) {
    throw new Error(`[gaia] 记录 ${taskId} 缺少 Question`);
  }
  const answer = nonEmptyText(
    raw['Final answer'] ?? raw.final_answer ?? raw.answer
  );
  if (!answer) {
    throw new Error(`[gaia] 记录 ${taskId} 缺少 Final answer`);
  }
  const levelRaw = raw.Level ?? raw.level;
  const level =
    typeof levelRaw === 'number' || typeof levelRaw === 'string'
      ? String(levelRaw)
      : undefined;
  const fileName = nonEmptyText(raw.file_name);
  return {
    taskId,
    question,
    answer,
    ...(level ? { level } : {}),
    ...(fileName ? { fileName } : {}),
  };
}

function buildPrompt(parsed: {
  question: string;
  level?: string;
  fileName?: string;
}): string {
  const lines = [
    '你正在完成 GAIA 通用助手基准任务，请给出最终答案。',
    ...(parsed.level ? [`难度级别：Level ${parsed.level}`] : []),
    ...(parsed.fileName
      ? [
          `附件文件名：${parsed.fileName}（若工作区内存在同名文件，请读取后作答）`,
        ]
      : []),
    '',
    `问题：${parsed.question}`,
    '',
    '要求：完成必要推理或工具检索后，只输出简短最终答案本身（不要解释过程，不要添加“答案是：”等前缀）。',
  ];
  return lines.join('\n');
}

/** 判分模型输入（官方 quasi-exact 的等价性判定所需上下文） */
export interface GaiaJudgeInput {
  question: string;
  groundTruth: string;
  predicted: string;
  level?: string;
}

/** 判分模型结论 */
export interface GaiaJudgeVerdict {
  /** 模型答案与标准答案**语义等价**（官方 quasi-exact 的核心判据） */
  equivalent: boolean;
  /** 判定理由（写进断言 reason，便于复核） */
  reason?: string;
}

/**
 * 适配器选项（2026-12-17，B 类 GAIA）：
 *
 * `judge` 是**可选**的等价性判定器 —— 官方 quasi-exact 允许「规范化不等值但语义等价」得 0.5。
 *
 * - 未注入 ⇒ 只做确定性判分（`scoringStandard` 用 `gaia-normalized-exact-match`）；
 * - 注入后 ⇒ 三段分 `1 / 0.5 / 0`（`scoringStandard` 应标注 `gaia-quasi-exact-judged`）；
 * - **判分模型抛错必须向上抛**（由 runner 归为基建失败、不计入 pass 分母），不得吞成"模型答错"。
 *
 * 分数语义（`types.ts#AssertResult.score`）：`pass` 只表示**完全正确**（= 1 分），
 * 等价段的 0.5 记为 `pass: false` + `score: 0.5` —— 于是 `pass1` 不被部分分抬高，
 * 部分分只经 `scoreMean` 体现。
 */
export interface GaiaAdapterOptions {
  judge?: (input: GaiaJudgeInput) => Promise<GaiaJudgeVerdict>;
}

/** 构造 GAIA 适配器（可注入等价性判定器） */
export function createGaiaAdapter(
  options: GaiaAdapterOptions = {}
): BenchmarkAdapter<unknown> {
  const judge = options.judge;
  return {
    id: GAIA_ADAPTER_ID,
    displayName: 'GAIA (General AI Assistants)',
    toTasks(records, source) {
      return records.map((raw, index): EvalTask => {
        const parsed = parseGaiaRecord(index, raw);
        return {
          id: `${source.benchmark}:${parsed.taskId}`,
          name: `GAIA ${parsed.level ? `L${parsed.level} ` : ''}${parsed.taskId}`,
          level: 'L1',
          assertionPolarity: 'positive',
          prompt: () => buildPrompt(parsed),
          source: {
            ...makeBenchmarkSource(source, parsed.taskId),
            // 子类（X4）：GAIA 的 Level 1/2/3 是显式难度分档
            ...(parsed.level ? { category: `level-${parsed.level}` } : {}),
          },
          assert: async ({ finalText }) => {
            const deterministic = scoreGaiaAnswer(finalText, parsed.answer);
            // 官方 quasi-exact 三段分：exact ⇒ 1；判分模型判等价 ⇒ 0.5；其余 ⇒ 0
            if (deterministic.pass) return { pass: true, score: 1 };
            if (!judge) {
              return {
                pass: false,
                score: 0,
                ...(deterministic.reason
                  ? { reason: deterministic.reason }
                  : {}),
              };
            }
            // 判分模型异常**不捕获**：向上抛 ⇒ runner 记为基建失败（不计入 pass 分母）
            const judged = await judge({
              question: parsed.question,
              groundTruth: parsed.answer,
              predicted: finalText.trim(),
              ...(parsed.level ? { level: parsed.level } : {}),
            });
            return judged.equivalent
              ? {
                  // 语义等价但非 exact ⇒ 官方 quasi-exact 的 0.5 段（pass 仍为 false：非完全正确）
                  pass: false,
                  score: 0.5,
                  reason: `确定性判分不等值 ⇒ 判分模型判为等价，按准精确口径记部分分 0.5${judged.reason ? `：${judged.reason}` : ''}`,
                }
              : {
                  pass: false,
                  score: 0,
                  reason: `确定性判分不等值，判分模型亦判为不等价${judged.reason ? `：${judged.reason}` : ''}`,
                };
          },
        };
      });
    },
  };
}

/** 缺省适配器（未注入判分模型：只做确定性归一化判分） */
export const gaiaAdapter = createGaiaAdapter();
