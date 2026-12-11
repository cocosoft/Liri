// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 任务完成总结（2026-12-06）。
 *
 * 背景：编排任务（PDL / 阶段链）结束后，用户只收到
 * 「✅ 编排任务完成：X/Y 步完成。步骤详情见编排面板。」—— 只有计数，没有**做了什么**。
 * 各步骤/阶段的真实产出其实已经存在于 `StepResult.output` / `StageRecord.artifact`，
 * 但终态回执从未消费它们 ⇒ 用户看不到任务总结。
 *
 * 本模块把产出压成**用户可读的要点**（纯函数、零 IO、无 LLM 调用）：
 * 去掉 `[STEP_STATUS]` 等结构化标记，取每步最能代表结论的一行，截断到固定长度。
 * 不做语义改写，避免编造（CS06）。
 */

/**
 * 完成度状态（用于图标；刻意不复用状态机词汇，避免状态棘轮要求登记展示层措辞）
 *
 * 2026-12-11 新增 `unverified`：步骤/阶段**跑完了但没有结论标记**（未证实达成）。
 * 它与 `failure`（明确未达成）不同：不把历史计划打红，但也不能画成 ✅。
 */
export type CompletionStatus =
  | 'success'
  | 'failure'
  | 'omitted'
  | 'waiting'
  | 'unverified';

export interface CompletionSummaryItem {
  /** 用户可读的步骤/阶段名 */
  label: string;
  status: CompletionStatus;
  /** 该步/阶段的结论摘要（可为空） */
  detail?: string;
}

/** 步骤结论/阻断等结构化标记（只用于展示层剥离，不参与状态判定） */
const TASK_MARKER_RE =
  /\[(?:STEP_STATUS|STEP_BLOCKED|NON_CONVERGED|DEPENDENCY_[A-Z_]+)[^\]]*\]/gi;

const STATUS_ICON: Record<CompletionStatus, string> = {
  success: '✅',
  failure: '⚠️',
  omitted: '⛔',
  waiting: '⏸',
  unverified: '❔',
};

/** 去掉结构化标记，保留人读正文 */
export function stripTaskMarkers(text: string): string {
  return text
    .replace(TASK_MARKER_RE, '')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

/**
 * 从步骤/阶段产出中取一行结论（≤ `maxChars`）。
 *
 * 优先取**靠后的有效行**（步骤提示要求最后汇报结果），过短的行（如 `完成`）回退到首行；
 * 去掉列表前缀并压平空白，避免正文里出现 `- - xxx`。
 */
export function summarizeTaskOutput(
  text: string | undefined,
  maxChars = 160
): string {
  const cleaned = stripTaskMarkers(text ?? '');
  if (!cleaned) return '';
  const lines = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^[-*_]{2,}$/.test(line));
  if (lines.length === 0) return '';
  const candidate =
    [...lines].reverse().find((line) => line.length >= 6) ?? lines[0]!;
  const oneLine = candidate
    .replace(/^[-*+]\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return oneLine.length > maxChars ? `${oneLine.slice(0, maxChars)}…` : oneLine;
}

/**
 * 组装「完成情况」要点；无有效项 ⇒ 空串（调用方据此不追加，避免空标题）。
 *
 * @param maxItems 最多展示条数（超出以「另有 N 项」收口，防长任务刷屏）
 */
export function buildCompletionSummary(
  items: readonly CompletionSummaryItem[],
  maxItems = 8
): string {
  const meaningful = items.filter((item) => item.label.trim());
  if (meaningful.length === 0) return '';
  const shown = meaningful.slice(0, maxItems);
  const lines = shown.map((item) => {
    const detail = item.detail?.trim();
    return `- ${STATUS_ICON[item.status]} ${item.label.trim()}${
      detail ? `：${detail}` : ''
    }`;
  });
  if (meaningful.length > maxItems) {
    lines.push(`- …另有 ${meaningful.length - maxItems} 项`);
  }
  return `完成情况：\n${lines.join('\n')}`;
}
