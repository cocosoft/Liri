/**
 * 编辑变更摘要（阶段 2，2026-12-25）
 *
 * 优先用 officecli `view <file> text` 对比编辑前后的文本（文本级 diff）；
 * 任一视图缺失时退化为「文件元数据 + 字节变化」摘要并显式标 `coarse`。
 */

export type OfficeChangeSummaryMode = 'text' | 'coarse';

export interface OfficeChangeSummary {
  mode: OfficeChangeSummaryMode;
  /** 文件字节是否发生变化（以 sha256 为准） */
  changed: boolean;
  summary: string;
  beforeSha256: string | null;
  afterSha256: string;
  beforeBytes: number;
  afterBytes: number;
  addedCount?: number;
  removedCount?: number;
  additions?: string[];
  removals?: string[];
  /** 截断/近似说明（如实） */
  note?: string;
}

const MAX_DIFF_LINES = 20;
const MAX_DIFF_LINE_CHARS = 200;
/** LCS 动态规划最大单元数（超出后退回首尾裁剪近似区间，避免长文档内存/耗时失控） */
const LCS_MAX_CELLS = 250_000;

function clipLine(line: string): string {
  return line.length > MAX_DIFF_LINE_CHARS
    ? `${line.slice(0, MAX_DIFF_LINE_CHARS)}…`
    : line;
}

/**
 * 行级差异：先裁剪首尾公共行；中间区间用 LCS（最长公共子序列）求最小删除/新增。
 * 中间区间过大（超过 LCS_MAX_CELLS）时退化回「整段删除/新增」并标 approximate。
 */
export function diffTextLines(
  beforeText: string,
  afterText: string
): { removals: string[]; additions: string[]; approximate: boolean } {
  const before = beforeText.split(/\r?\n/);
  const after = afterText.split(/\r?\n/);
  let start = 0;
  while (
    start < before.length &&
    start < after.length &&
    before[start] === after[start]
  ) {
    start += 1;
  }
  let endBefore = before.length - 1;
  let endAfter = after.length - 1;
  while (
    endBefore >= start &&
    endAfter >= start &&
    before[endBefore] === after[endAfter]
  ) {
    endBefore -= 1;
    endAfter -= 1;
  }
  const beforeMid = before.slice(start, endBefore + 1);
  const afterMid = after.slice(start, endAfter + 1);
  if (beforeMid.length === 0 || afterMid.length === 0) {
    return {
      removals: beforeMid.filter((line) => line.trim() !== ''),
      additions: afterMid.filter((line) => line.trim() !== ''),
      approximate: false,
    };
  }

  const n = beforeMid.length;
  const m = afterMid.length;
  if (n * m > LCS_MAX_CELLS) {
    const beforeSet = new Set(beforeMid.filter((l) => l.trim() !== ''));
    return {
      removals: beforeMid.filter((line) => line.trim() !== ''),
      additions: afterMid.filter((line) => line.trim() !== ''),
      approximate: afterMid.some(
        (line) => line.trim() !== '' && beforeSet.has(line)
      ),
    };
  }

  // dp[i][j] = beforeMid[i..] 与 afterMid[j..] 的 LCS 长度
  const width = m + 1;
  const dp = new Int32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * width + j] =
        beforeMid[i] === afterMid[j]
          ? dp[(i + 1) * width + (j + 1)] + 1
          : Math.max(dp[(i + 1) * width + j], dp[i * width + (j + 1)]);
    }
  }
  const removals: string[] = [];
  const additions: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (beforeMid[i] === afterMid[j]) {
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
      if (beforeMid[i].trim() !== '') removals.push(beforeMid[i]);
      i += 1;
    } else {
      if (afterMid[j].trim() !== '') additions.push(afterMid[j]);
      j += 1;
    }
  }
  while (i < n) {
    if (beforeMid[i].trim() !== '') removals.push(beforeMid[i]);
    i += 1;
  }
  while (j < m) {
    if (afterMid[j].trim() !== '') additions.push(afterMid[j]);
    j += 1;
  }
  return { removals, additions, approximate: false };
}

export function buildOfficeChangeSummary(params: {
  beforeText: string | null;
  afterText: string | null;
  beforeSha256: string | null;
  afterSha256: string;
  beforeBytes: number;
  afterBytes: number;
}): OfficeChangeSummary {
  const {
    beforeText,
    afterText,
    beforeSha256,
    afterSha256,
    beforeBytes,
    afterBytes,
  } = params;
  const changed = beforeSha256 !== afterSha256;

  if (beforeText !== null && afterText !== null) {
    const { removals, additions, approximate } = diffTextLines(
      beforeText,
      afterText
    );
    const textChanged = removals.length > 0 || additions.length > 0;
    const lines: string[] = [];
    if (!changed) {
      lines.push('编辑后文件字节未变化');
    } else if (!textChanged) {
      lines.push(
        `文件字节已更新（${beforeBytes} → ${afterBytes} 字节），文本级内容未变化`
      );
    } else {
      lines.push(
        `文本级变更：+${additions.length} 行 / -${removals.length} 行（${beforeBytes} → ${afterBytes} 字节）`
      );
    }
    const notes: string[] = [];
    if (approximate) {
      notes.push(
        '差异区间过大，已退回首尾裁剪近似区间（可能包含区间内未变行）'
      );
    }
    if (additions.length > MAX_DIFF_LINES || removals.length > MAX_DIFF_LINES) {
      notes.push(`仅展示前 ${MAX_DIFF_LINES} 行`);
    }
    return {
      mode: 'text',
      changed,
      summary: lines.join('；'),
      beforeSha256,
      afterSha256,
      beforeBytes,
      afterBytes,
      addedCount: additions.length,
      removedCount: removals.length,
      additions: additions.slice(0, MAX_DIFF_LINES).map(clipLine),
      removals: removals.slice(0, MAX_DIFF_LINES).map(clipLine),
      ...(notes.length > 0 ? { note: notes.join('；') } : {}),
    };
  }

  const shortBefore = beforeSha256 ? beforeSha256.slice(0, 12) : '(无)';
  const shortAfter = afterSha256.slice(0, 12);
  return {
    mode: 'coarse',
    changed,
    summary:
      `文件元数据摘要（coarse，未取得文本视图）：${beforeBytes} → ${afterBytes} 字节，` +
      `sha256 ${shortBefore} → ${shortAfter}`,
    beforeSha256,
    afterSha256,
    beforeBytes,
    afterBytes,
  };
}

export function formatOfficeChangeSummary(
  summary: OfficeChangeSummary
): string {
  const lines = [`变更摘要：${summary.summary}`];
  if (summary.mode === 'text') {
    for (const line of summary.removals ?? []) lines.push(`- ${line}`);
    for (const line of summary.additions ?? []) lines.push(`+ ${line}`);
  }
  if (summary.note) lines.push(`说明：${summary.note}`);
  return lines.join('\n');
}
