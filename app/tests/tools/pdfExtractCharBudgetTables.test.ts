/**
 * Issue #1530：media_pdf_extract 字符预算截断页时必须按剩余预算保留表格行，
 * 不得把表格无条件清空。
 */
import { describe, it, expect } from 'bun:test';
import {
  applyCharBudget,
  renderPagesAsText,
  type PdfPageResult,
} from '../../../packages/tool-media/src/tool-media/PdfExtractTool';

function tablePage(rows: string[][]): PdfPageResult {
  let chars = 0;
  for (const row of rows) for (const cell of row) chars += cell.length;
  return {
    pageNumber: 1,
    source: 'text',
    blocks: [],
    tables: [{ rows, bbox: [0, 0, 1, 1] }],
    charCount: chars,
  };
}

describe('PDF 字符预算表格保留（Issue #1530）', () => {
  it('表-only 页超预算时保留可容纳的表头行', () => {
    const page = tablePage([
      ['ab', 'cd'],
      ['1', '2'],
    ]);
    const result = applyCharBudget([page], 5);
    expect(result.truncated).toBe(true);
    expect(result.truncatedAtPage).toBe(1);
    expect(result.pages).toHaveLength(1);
    const kept = result.pages[0]!;
    expect(kept.tables).toHaveLength(1);
    expect(kept.tables[0]!.rows).toEqual([['ab', 'cd']]);
    expect(kept.charCount).toBe(4);
    expect(kept.truncated).toBe(true);

    const text = renderPagesAsText(result.pages);
    expect(text).toContain('| ab | cd |');
    expect(text).not.toContain('| 1 | 2 |');
  });

  it('表头都放不下时跳过该表，页面仍保留并标记截断', () => {
    const page = tablePage([['ab', 'cd']]);
    const result = applyCharBudget([page], 3);
    expect(result.truncated).toBe(true);
    expect(result.truncatedAtPage).toBe(1);
    expect(result.pages).toHaveLength(1);
    expect(result.pages[0]!.tables).toEqual([]);
    expect(result.pages[0]!.charCount).toBe(0);
    expect(result.pages[0]!.truncated).toBe(true);
  });

  it('负向对照：整页在预算内时原样保留且不截断', () => {
    const page = tablePage([
      ['ab', 'cd'],
      ['1', '2'],
    ]);
    const result = applyCharBudget([page], 6);
    expect(result.truncated).toBe(false);
    expect(result.pages).toHaveLength(1);
    expect(result.pages[0]!.tables[0]!.rows).toEqual([
      ['ab', 'cd'],
      ['1', '2'],
    ]);
    expect(result.pages[0]!.charCount).toBe(6);
  });
});
