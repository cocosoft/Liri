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

function clipLine(line: string): string {
  return line.length > MAX_DIFF_LINE_CHARS
    ? `${line.slice(0, MAX_DIFF_LINE_CHARS)}…`
    : line;
}

/**
 * 行级差异：裁剪首尾公共行后，把中间区间记为删除/新增。
 * 单点局部编辑精确；多处分散编辑可能包含中间未变行（已在 note 如实标注）。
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
  const removals = before
    .slice(start, endBefore + 1)
    .filter((line) => line.trim() !== '');
  const additions = after
    .slice(start, endAfter + 1)
    .filter((line) => line.trim() !== '');
  // 中间区间同时含相同行 ⇒ 差异是近似区间（非最小编辑脚本）
  const beforeSlice = new Set(
    before.slice(start, endBefore + 1).filter((l) => l.trim() !== '')
  );
  const approximate = after
    .slice(start, endAfter + 1)
    .some((line) => line.trim() !== '' && beforeSlice.has(line));
  return { removals, additions, approximate };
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
      notes.push('差异区间按首尾公共行裁剪，可能包含区间内未变行');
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

export function formatOfficeChangeSummary(summary: OfficeChangeSummary): string {
  const lines = [`变更摘要：${summary.summary}`];
  if (summary.mode === 'text') {
    for (const line of summary.removals ?? []) lines.push(`- ${line}`);
    for (const line of summary.additions ?? []) lines.push(`+ ${line}`);
  }
  if (summary.note) lines.push(`说明：${summary.note}`);
  return lines.join('\n');
}
