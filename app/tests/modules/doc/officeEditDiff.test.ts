/**
 * Office 变更差异摘要（阶段 2 边界补齐）：LCS 最小行级差异
 */
import { describe, expect, it } from 'bun:test';
import {
  buildOfficeChangeSummary,
  diffTextLines,
} from '@openliri/office/doc/edit/OfficeEditDiff';

describe('diffTextLines（LCS 最小行级差异）', () => {
  it('单点替换：精确给出删除行与新增行', () => {
    const result = diffTextLines('标题\n旧正文\n结尾', '标题\n新正文\n结尾');
    expect(result.removals).toEqual(['旧正文']);
    expect(result.additions).toEqual(['新正文']);
    expect(result.approximate).toBe(false);
  });

  it('多处分散编辑：不把中间未变行算成差异', () => {
    const before = ['A', 'b', 'C', 'D', 'e'].join('\n');
    const after = ['A', 'B', 'C', 'D', 'E'].join('\n');
    const result = diffTextLines(before, after);
    expect(result.removals).toEqual(['b', 'e']);
    expect(result.additions).toEqual(['B', 'E']);
    expect(result.approximate).toBe(false);
  });

  it('中间插入/删除行', () => {
    const inserted = diffTextLines('A\nC', 'A\nB\nC');
    expect(inserted.removals).toEqual([]);
    expect(inserted.additions).toEqual(['B']);

    const removed = diffTextLines('A\nB\nC', 'A\nC');
    expect(removed.removals).toEqual(['B']);
    expect(removed.additions).toEqual([]);
  });

  it('完全一致：无差异且不标近似', () => {
    const result = diffTextLines('A\nB\nC', 'A\nB\nC');
    expect(result.removals).toEqual([]);
    expect(result.additions).toEqual([]);
    expect(result.approximate).toBe(false);
  });

  it('汇总：LCS 最小差异不再附加「近似区间」说明', () => {
    const summary = buildOfficeChangeSummary({
      beforeText: 'A\nb\nC\nD\ne',
      afterText: 'A\nB\nC\nD\nE',
      beforeSha256: 'a'.repeat(64),
      afterSha256: 'b'.repeat(64),
      beforeBytes: 10,
      afterBytes: 12,
    });
    expect(summary.mode).toBe('text');
    expect(summary.addedCount).toBe(2);
    expect(summary.removedCount).toBe(2);
    expect(summary.additions).toEqual(['B', 'E']);
    expect(summary.removals).toEqual(['b', 'e']);
    expect(summary.note).toBeUndefined();
  });
});
