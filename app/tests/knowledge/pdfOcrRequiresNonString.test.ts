/**
 * PdfOcrExtractor.requiresOcr 非字符串 text 守卫回归（issue #2226）。
 */
import { describe, expect, it } from 'bun:test';
import { requiresOcr } from '@openliri/knowledge/ingestion/extractors/PdfOcrExtractor';

describe('requiresOcr 非字符串 text（issue #2226）', () => {
  it('null/undefined/number/空串按空文本判定且不抛错，正常文本语义不回归', () => {
    expect(requiresOcr(null as never, 2)).toBe(true);
    expect(requiresOcr(undefined as never, 2)).toBe(true);
    expect(requiresOcr(123 as never, 2)).toBe(true);
    expect(requiresOcr('', 2)).toBe(true);
    expect(requiresOcr('x'.repeat(1000), 2)).toBe(false);
    expect(requiresOcr('abc', Number.NaN as never)).toBe(false);
  });
});
