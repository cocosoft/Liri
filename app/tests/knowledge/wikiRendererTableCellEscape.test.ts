/**
 * WikiRenderer 表格单元格转义回归（issue #2538）。
 */
import { describe, expect, it } from 'bun:test';
import { WikiRenderer } from '@openliri/knowledge/wiki/WikiRenderer';

describe('WikiRenderer 表格单元格转义（issue #2538）', () => {
  it('renderFieldDoc 转义竖线并把换行压成单行', () => {
    const renderer = new WikiRenderer();
    const doc = renderer.renderFieldDoc({
      kind: 'person',
      displayName: '人物',
      description: 'desc',
      fields: {
        'a|b': {
          type: 'st|ring',
          required: false,
          description: 'x|y\nline2',
        },
      },
    } as never);
    expect(doc).toContain('| a\\|b | st\\|ring | 否 | x\\|y line2 |');
    const fieldRows = doc.split('\n').filter((line) => line.startsWith('| a'));
    expect(fieldRows).toHaveLength(1);
  });

  it('renderIndex 转义类型名与最近编辑 id 中的竖线', async () => {
    const renderer = new WikiRenderer();
    const index = await renderer.renderIndex({
      byKind: { 'a|b': 2 },
      recentEdits: [{ id: 'p|q', title: 'T', updatedAt: 0 }],
    });
    expect(index).toContain('| a\\|b | 2 |');
    expect(index).toContain('| [[p\\|q]] | 1970-01-01 |');
  });
});
