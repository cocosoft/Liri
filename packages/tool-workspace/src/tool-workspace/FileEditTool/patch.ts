/**
 * Unified diff 文本补丁解析 / 应用（#1617）
 *
 * 仅支持标准 `@@ -oldStart[,oldCount] +newStart[,newCount] @@` hunk 文本：
 * - 忽略 `diff --git` / `index` / `---` / `+++` 文件头；
 * - 支持多 hunk 原子应用（任一处上下文不匹配 ⇒ 不产生任何修改）；
 * - 精确匹配（不做模糊回退），失败信息带 hunk 序号/期望/实际，便于模型重新 file_read 后修正；
 * - 新增行经 `transformAddedLine`（输出护栏只作用于模型新增 delta）。
 */
export interface PatchHunkLine {
  kind: 'context' | 'remove' | 'add';
  text: string;
  /** #2364：该行紧跟 `\ No newline at end of file` 标记 */
  noNewline?: boolean;
}

export interface ParsedPatchHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: PatchHunkLine[];
}

export interface UnifiedPatchApplyOptions {
  /** 仅作用于 `+` 新增行（输出护栏/脱敏入口） */
  transformAddedLine?: (line: string) => string;
}

export type UnifiedPatchApplyResult =
  | { ok: true; content: string; hunks: number; linesChanged: number }
  | { ok: false; error: string };

export function parseUnifiedPatch(
  patch: string
): { ok: true; hunks: ParsedPatchHunk[] } | { ok: false; error: string } {
  const lines = patch.replace(/\r\n/g, '\n').split('\n');
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const hunks: ParsedPatchHunk[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (
      line === '' ||
      line.startsWith('diff --git ') ||
      line.startsWith('index ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ')
    ) {
      i += 1;
      continue;
    }
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!match) {
      return {
        ok: false,
        error: `patch 第 ${i + 1} 行无法解析（期望 @@ -old +new @@ hunk 头）：${line}`,
      };
    }
    const oldStart = Number(match[1]);
    const oldCount = match[2] === undefined ? 1 : Number(match[2]);
    const newStart = Number(match[3]);
    const newCount = match[4] === undefined ? 1 : Number(match[4]);
    i += 1;
    const hunkLines: PatchHunkLine[] = [];
    while (i < lines.length) {
      const current = lines[i];
      if (current.startsWith('@@ ') || current.startsWith('diff --git ')) {
        break;
      }
      if (current.startsWith('\\ No newline at end of file')) {
        // #2364：记录末尾无换行标记到上一行，供应用时恢复文件末尾换行语义
        const previous = hunkLines[hunkLines.length - 1];
        if (previous) previous.noNewline = true;
        i += 1;
        continue;
      }
      if (current === '') {
        hunkLines.push({ kind: 'context', text: '' });
        i += 1;
        continue;
      }
      const prefix = current[0];
      if (prefix === ' ' || prefix === '-' || prefix === '+') {
        hunkLines.push({
          kind: prefix === ' ' ? 'context' : prefix === '-' ? 'remove' : 'add',
          text: current.slice(1),
        });
        i += 1;
        continue;
      }
      return {
        ok: false,
        error: `patch 第 ${i + 1} 行前缀非法（期望 ' ' / '-' / '+'）：${current}`,
      };
    }
    const oldLines = hunkLines.filter((l) => l.kind !== 'add').length;
    const newLines = hunkLines.filter((l) => l.kind !== 'remove').length;
    if (oldLines !== oldCount || newLines !== newCount) {
      return {
        ok: false,
        error:
          `patch hunk 行数不匹配（声明 -${oldCount}/+${newCount}，` +
          `实际 -${oldLines}/+${newLines}）`,
      };
    }
    hunks.push({
      oldStart,
      oldCount,
      newStart,
      newCount,
      lines: hunkLines,
    });
  }
  if (hunks.length === 0) {
    return { ok: false, error: 'patch 中未找到 @@ hunk' };
  }
  return { ok: true, hunks };
}

/** 把统一 diff 文本原子应用到文件内容（失败不返回部分结果） */
/**
 * issue #2264：按实际受影响行计数（公共前后缀之外的变更/增删行），
 * 同行替换也计为 1，而不是净行数差。
 */
export function countChangedLines(oldText: string, newText: string): number {
  const normalize = (s: string) => s.replace(/\r\n/g, '\n');
  const oldNorm = normalize(oldText);
  const newNorm = normalize(newText);
  if (oldNorm === newNorm) return 0;
  const oldLines = oldNorm.split('\n');
  const newLines = newNorm.split('\n');
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] ===
      newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }
  const oldMid = oldLines.length - prefix - suffix;
  const newMid = newLines.length - prefix - suffix;
  return Math.max(oldMid, newMid);
}

export function applyUnifiedPatch(
  content: string,
  patch: string,
  options: UnifiedPatchApplyOptions = {}
): UnifiedPatchApplyResult {
  const parsed = parseUnifiedPatch(patch);
  if (!parsed.ok) return parsed;
  // #2383：CRLF 源文件按统一 LF 比较，写回时恢复原行尾风格
  const usesCRLF = content.includes('\r\n');
  const normalizedContent = usesCRLF ? content.replace(/\r\n/g, '\n') : content;
  const sourceLines = normalizedContent.split('\n');
  const out: string[] = [];
  let srcIndex = 0;
  let addedNoNewline = false;
  let removedNoNewline = false;
  let contextNoNewline = false;
  for (let h = 0; h < parsed.hunks.length; h++) {
    const hunk = parsed.hunks[h] as ParsedPatchHunk;
    const startIndex = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1;
    if (!Number.isInteger(startIndex) || startIndex < 0) {
      return {
        ok: false,
        error: `patch hunk #${h + 1} 起始行非法：${hunk.oldStart}`,
      };
    }
    if (startIndex < srcIndex) {
      return {
        ok: false,
        error: `patch hunk #${h + 1} 顺序重叠或倒序（行 ${startIndex + 1}）`,
      };
    }
    if (startIndex > sourceLines.length) {
      return {
        ok: false,
        error: `patch hunk #${h + 1} 起始行超出文件范围（行 ${startIndex + 1}）`,
      };
    }
    out.push(...sourceLines.slice(srcIndex, startIndex));
    srcIndex = startIndex;
    for (const op of hunk.lines) {
      if (op.kind === 'add') {
        if (op.noNewline) addedNoNewline = true;
        out.push(
          options.transformAddedLine
            ? options.transformAddedLine(op.text)
            : op.text
        );
        continue;
      }
      if (op.noNewline) {
        if (op.kind === 'remove') removedNoNewline = true;
        else contextNoNewline = true;
      }
      const actual = sourceLines[srcIndex];
      if (actual === undefined || actual !== op.text) {
        return {
          ok: false,
          error:
            `patch hunk #${h + 1} 上下文未匹配（文件第 ${srcIndex + 1} 行）：` +
            `期望 ${JSON.stringify(op.text)}，实际 ${JSON.stringify(actual)}；` +
            '请先 file_read 后重新生成 patch',
        };
      }
      if (op.kind === 'context') out.push(actual);
      srcIndex += 1;
    }
  }
  out.push(...sourceLines.slice(srcIndex));
  let rawNextContent = out.join('\n');
  // #2364：按 No newline 标记调整输出文件末尾换行
  if (addedNoNewline || contextNoNewline) {
    rawNextContent = rawNextContent.replace(/\n$/, '');
  } else if (removedNoNewline && !rawNextContent.endsWith('\n')) {
    rawNextContent += '\n';
  }
  const nextContent = usesCRLF
    ? rawNextContent.replace(/\n/g, '\r\n')
    : rawNextContent;
  const linesChanged = countChangedLines(sourceLines.join('\n'), nextContent);
  return {
    ok: true,
    content: nextContent,
    hunks: parsed.hunks.length,
    linesChanged,
  };
}
