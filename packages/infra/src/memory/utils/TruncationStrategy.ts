/**
 * Memory截断策略
 * 参考CC_CODE MEMORY.md截断逻辑
 * 实现200行/25KB精确截断
 */

export const MEMORY_TRUNCATION_CONFIG = {
  ENTRYPOINT_NAME: 'MEMORY.md',
  MAX_ENTRYPOINT_LINES: 200,
  MAX_ENTRYPOINT_BYTES: 25_000,
};

export interface TruncationResult {
  content: string;
  lineCount: number;
  byteCount: number;
  wasLineTruncated: boolean;
  wasByteTruncated: boolean;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 去掉按字节切分后尾部不完整的 UTF-8 码点，保证结果仍是合法 UTF-8。 */
function trimIncompleteUtf8Tail(buffer: Buffer): Buffer {
  if (buffer.length === 0) return buffer;
  let lead = buffer.length - 1;
  while (lead >= 0 && (buffer[lead] & 0xc0) === 0x80) lead -= 1;
  if (lead < 0) return Buffer.alloc(0);

  const leadByte = buffer[lead];
  let expected = 1;
  if ((leadByte & 0xe0) === 0xc0) expected = 2;
  else if ((leadByte & 0xf0) === 0xe0) expected = 3;
  else if ((leadByte & 0xf8) === 0xf0) expected = 4;

  return buffer.length - lead >= expected ? buffer : buffer.subarray(0, lead);
}

/**
 * 按 UTF-8 字节上限截断文本（GitHub #97）。
 *
 * `maxBytes` 是字节数，不能用 `String#slice` 的 UTF-16 下标代替：
 * 中文一个字 3 字节，按下标截断会超限或切坏码点。优先在最后一个完整换行处截断；
 * 没有可用换行时保留不超过上限的最长合法 UTF-8 前缀。
 */
export function truncateUtf8ToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  const buffer = Buffer.from(text, 'utf-8');
  if (buffer.length <= maxBytes) return text;

  const prefix = buffer.subarray(0, maxBytes);
  const lastNewline = prefix.lastIndexOf(0x0a);
  if (lastNewline > 0) {
    return prefix.subarray(0, lastNewline).toString('utf-8');
  }
  return trimIncompleteUtf8Tail(prefix).toString('utf-8');
}

export function truncateMemoryContent(raw: string): TruncationResult {
  const trimmed = raw.trim();
  const contentLines = trimmed.split('\n');
  const lineCount = contentLines.length;
  const byteCount = Buffer.byteLength(trimmed, 'utf-8');

  const wasLineTruncated =
    lineCount > MEMORY_TRUNCATION_CONFIG.MAX_ENTRYPOINT_LINES;
  const wasByteTruncated =
    byteCount > MEMORY_TRUNCATION_CONFIG.MAX_ENTRYPOINT_BYTES;

  if (!wasLineTruncated && !wasByteTruncated) {
    return {
      content: trimmed,
      lineCount,
      byteCount,
      wasLineTruncated,
      wasByteTruncated,
    };
  }

  let truncated = wasLineTruncated
    ? contentLines
        .slice(0, MEMORY_TRUNCATION_CONFIG.MAX_ENTRYPOINT_LINES)
        .join('\n')
    : trimmed;

  truncated = truncateUtf8ToBytes(
    truncated,
    MEMORY_TRUNCATION_CONFIG.MAX_ENTRYPOINT_BYTES
  );

  const reason =
    wasByteTruncated && !wasLineTruncated
      ? `${formatFileSize(byteCount)} (limit: ${formatFileSize(MEMORY_TRUNCATION_CONFIG.MAX_ENTRYPOINT_BYTES)}) — index entries are too long`
      : wasLineTruncated && !wasByteTruncated
        ? `${lineCount} lines (limit: ${MEMORY_TRUNCATION_CONFIG.MAX_ENTRYPOINT_LINES})`
        : `${lineCount} lines and ${formatFileSize(byteCount)}`;

  return {
    content:
      truncated +
      `\n\n> WARNING: ${MEMORY_TRUNCATION_CONFIG.ENTRYPOINT_NAME} is ${reason}. Only part of it was loaded. Keep index entries to one line under ~200 chars; move detail into topic files.`,
    lineCount,
    byteCount,
    wasLineTruncated,
    wasByteTruncated,
  };
}
