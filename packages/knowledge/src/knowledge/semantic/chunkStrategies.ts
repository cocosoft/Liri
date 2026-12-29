/**
 * 文档分块策略（从 chunker 拆出）：行窗口 / 标题感知 / 自适应 / 父子分块。
 */
import type { CodeChunk, ChunkOptions } from './chunker';

/** 默认最大分块字符数 */
export const DEFAULT_MAX_CHUNK_CHARS = 4000;

/** 安全拆分过大分块 */
function safeSplit(chunk: CodeChunk, maxChars: number): CodeChunk[] {
  const limit =
    Number.isFinite(maxChars) && maxChars > 0
      ? Math.floor(maxChars)
      : DEFAULT_MAX_CHUNK_CHARS;
  if (chunk.text.length <= limit) return [chunk];
  const lines = chunk.text.split('\n');
  const out: CodeChunk[] = [];
  let bufLines: string[] = [];
  let bufStart = chunk.startLine;
  const flush = (untilLineNo: number): void => {
    if (bufLines.length === 0) return;
    out.push({
      path: chunk.path,
      startLine: bufStart,
      endLine: untilLineNo,
      text: bufLines.join('\n'),
    });
    bufLines = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (line.length > limit) {
      flush(chunk.startLine + i - 1);
      for (let offset = 0; offset < line.length; offset += limit) {
        out.push({
          path: chunk.path,
          startLine: chunk.startLine + i,
          endLine: chunk.startLine + i,
          text: line.slice(offset, offset + limit),
        });
      }
      bufStart = chunk.startLine + i + 1;
      continue;
    }
    if (bufLines.join('\n').length + line.length + 1 > limit) {
      flush(chunk.startLine + i - 1);
      bufStart = chunk.startLine + i;
    }
    bufLines.push(line);
  }
  flush(chunk.startLine + lines.length - 1);
  return out;
}

/** 对文本进行行窗口分块 */
export function chunkText(
  text: string,
  filePath: string,
  windowLines: number,
  overlap: number,
  maxChunkChars: number = DEFAULT_MAX_CHUNK_CHARS
): CodeChunk[] {
  const lines = text.split(/\r?\n/);
  if (lines.length === 0 || (lines.length === 1 && lines[0] === '')) return [];
  const stride = Math.max(1, windowLines - overlap);
  const chunks: CodeChunk[] = [];
  for (let start = 0; start < lines.length; start += stride) {
    const end = Math.min(lines.length, start + windowLines);
    const slice = lines.slice(start, end).join('\n').trim();
    if (slice.length === 0) {
      if (end >= lines.length) break;
      continue;
    }
    const window: CodeChunk = {
      path: filePath,
      startLine: start + 1,
      endLine: end,
      text: slice,
    };
    for (const sub of safeSplit(window, maxChunkChars)) chunks.push(sub);
    if (end >= lines.length) break;
  }
  return chunks;
}

/**
 * 标题感知分块：按 Markdown 标题（# ~ ######）分节，每节作为一个候选块。
 */
export function headingAwareChunk(
  text: string,
  filePath: string,
  windowLines: number = 60,
  maxChunkChars: number = 4000
): CodeChunk[] {
  const lines = text.split('\n');
  const sections: Array<{
    heading: string;
    startLine: number;
    endLine: number;
    sectionLines: string[];
  }> = [];
  let currentHeading = '';
  let sectionStart = 1;
  const sectionLines: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const headingMatch = lines[i]?.match(/^(#{1,6})\s+(.+)/);
    if (headingMatch && sectionLines.length > 0) {
      sections.push({
        heading: currentHeading || headingMatch[2]!,
        startLine: sectionStart,
        endLine: i,
        sectionLines: [...sectionLines],
      });
      sectionLines.length = 0;
      sectionStart = i + 1;
    }
    if (headingMatch) {
      currentHeading = headingMatch[2]!;
    }
    sectionLines.push(lines[i] ?? '');
  }

  if (sectionLines.length > 0) {
    sections.push({
      heading: currentHeading,
      startLine: sectionStart,
      endLine: lines.length,
      sectionLines: [...sectionLines],
    });
  }

  if (sections.length <= 1 && !sections[0]?.heading) {
    return chunkText(text, filePath, windowLines, 0, maxChunkChars);
  }

  const chunks: CodeChunk[] = [];
  for (const sec of sections) {
    const secText = sec.sectionLines.join('\n');
    if (secText.length <= maxChunkChars) {
      chunks.push({
        path: filePath,
        startLine: sec.startLine,
        endLine: sec.endLine,
        text: secText,
        contextHeader: sec.heading || undefined,
      });
    } else {
      const subChunks = chunkText(
        secText,
        filePath,
        windowLines,
        0,
        maxChunkChars
      ).map((c) => ({
        ...c,
        startLine: c.startLine + sec.startLine - 1,
        endLine: c.endLine + sec.startLine - 1,
        contextHeader: sec.heading || undefined,
      }));
      chunks.push(...subChunks);
    }
  }

  for (let i = 0; i < chunks.length; i++) {
    if (i > 0) {
      chunks[i]!.preChunkId =
        `${filePath}#L${chunks[i - 1]!.startLine}-L${chunks[i - 1]!.endLine}`;
    }
    if (i < chunks.length - 1) {
      chunks[i]!.nextChunkId =
        `${filePath}#L${chunks[i + 1]!.startLine}-L${chunks[i + 1]!.endLine}`;
    }
  }

  return chunks;
}

/** 自适应分块：有 Markdown 标题走父子分块，否则行窗口分块 */
export function autoChunk(
  text: string,
  filePath: string,
  options?: ChunkOptions
): CodeChunk[] {
  const windowLines = options?.windowLines ?? 60;
  const overlap = options?.overlap ?? 12;
  const maxChunkChars = options?.maxChunkChars ?? DEFAULT_MAX_CHUNK_CHARS;
  const hasHeadings = /^#{1,6}\s/m.test(text);

  if (hasHeadings) {
    return parentChildChunk(text, filePath, windowLines, maxChunkChars);
  }
  return chunkText(text, filePath, windowLines, overlap, maxChunkChars);
}

/** 父子分块：先标题感知得子块，再合并生成摘要父块 */
export function parentChildChunk(
  text: string,
  filePath: string,
  windowLines: number = 60,
  maxChunkChars: number = 4000
): CodeChunk[] {
  const childChunks = headingAwareChunk(
    text,
    filePath,
    windowLines,
    maxChunkChars
  );
  const parentChunks: CodeChunk[] = [];

  let currentParent: CodeChunk | null = null;
  let pendingChildren: CodeChunk[] = [];
  let currentSectionHeader: string | undefined;

  const finalizeParent = (): void => {
    if (!currentParent || currentParent.text.length === 0) return;
    const parentId = `${filePath}#L${currentParent.startLine}-L${currentParent.endLine}`;
    for (const child of pendingChildren) {
      child.parentChunkId = parentId;
    }
    parentChunks.push(currentParent);
    currentParent = null;
    pendingChildren = [];
  };

  for (let i = 0; i < childChunks.length; i++) {
    const child = childChunks[i]!;
    const header = child.contextHeader?.split(' > ').pop() ?? '';
    // #2035：contextHeader 为纯标题文本（不含 # 前缀），按章节标题变化切父块
    const sectionChanged =
      currentParent === null ||
      child.contextHeader !== currentSectionHeader;
    const isH2 = sectionChanged;

    if (isH2 || !currentParent) {
      finalizeParent();
      currentSectionHeader = child.contextHeader;

      currentParent = {
        path: filePath,
        startLine: child.startLine,
        endLine: child.endLine,
        text: `[摘要] ${header}: ${child.text.slice(0, 800)}`,
        contextHeader: child.contextHeader,
      };
    }

    pendingChildren.push(child);
    currentParent.endLine = Math.max(currentParent.endLine, child.endLine);
  }
  finalizeParent();

  for (let i = 0; i < parentChunks.length; i++) {
    if (i > 0) {
      parentChunks[i]!.preChunkId =
        `${filePath}#L${parentChunks[i - 1]!.startLine}-L${parentChunks[i - 1]!.endLine}`;
    }
    if (i < parentChunks.length - 1) {
      parentChunks[i]!.nextChunkId =
        `${filePath}#L${parentChunks[i + 1]!.startLine}-L${parentChunks[i + 1]!.endLine}`;
    }
  }

  return [...childChunks, ...parentChunks];
}
