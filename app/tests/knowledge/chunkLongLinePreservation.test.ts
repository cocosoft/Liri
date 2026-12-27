/**
 * Issue #1403：safeSplit 超长单行按 maxChars 切片保留全部内容。
 */
import { describe, expect, it } from 'bun:test';
import { chunkText } from '@openliri/knowledge/semantic/chunkStrategies';

describe('语义分块超长行保留', () => {
  it('超长单行所有字符被保留且每块不超限；正常多行不回归', () => {
    const text = 'x'.repeat(5000);
    const chunks = chunkText(text, 'big.txt', 60, 0, 1000);
    expect(chunks.length).toBe(5);
    expect(chunks.map((c) => c.text).join('')).toBe(text);
    expect(chunks.every((c) => c.text.length <= 1000)).toBe(true);

    const normal = chunkText('a\nb\nc', 'n.txt', 60, 0, 1000);
    expect(normal.map((c) => c.text).join('\n')).toBe('a\nb\nc');
  });
});
