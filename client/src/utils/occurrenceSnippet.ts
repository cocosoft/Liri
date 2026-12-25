/** 2026-12-26：occurrence snippet 匹配区间切分（用于高亮显示） */
export interface SplitOccurrenceSnippet {
  before: string;
  match: string;
  after: string;
}

export function splitOccurrenceSnippet(
  snippet: string,
  range: { start: number; end: number },
): SplitOccurrenceSnippet {
  const start = Math.max(0, Math.min(snippet.length, range.start));
  const end = Math.max(start, Math.min(snippet.length, range.end));
  return {
    before: snippet.slice(0, start),
    match: snippet.slice(start, end),
    after: snippet.slice(end),
  };
}
