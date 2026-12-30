/**
 * buildSourceChunks 超长单行切分回归（issue #2238）。
 */
import { describe, expect, it } from 'bun:test';
import { buildSourceChunks } from '@openliri/knowledge/source/sourceChunker';

describe('buildSourceChunks 超长单行（issue #2238）', () => {
  it('单行超过 maxChunkChars 时切分为多块且每块不超限', () => {
    const longLine = 'A'.repeat(250);
    const chunks = buildSourceChunks(
      {
        path: 'doc.pdf',
        text: longLine,
        locators: [{ lineStart: 1, lineEnd: 1, page: 1 }],
      } as never,
      { maxChunkChars: 100, windowLines: 60, overlap: 0 }
    );
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.text.length).toBeLessThanOrEqual(100);
    }
    expect(chunks.map((c) => c.text).join('')).toBe(longLine);
  });
});
