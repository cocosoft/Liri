/**
 * Issue #1471：WikiRenderer 非对象/缺字段输入容错。
 */
import { describe, expect, it } from 'bun:test';
import { WikiRenderer } from '@openliri/knowledge/wiki/WikiRenderer';

describe('WikiRenderer 输入容错', () => {
  it('缺 fields/非对象输入/缺 attributes 边/缺 stats 不抛错；正常渲染不回归', async () => {
    const renderer = new WikiRenderer();

    const minimal = await renderer.render({
      kind: 'person',
      id: 'p1',
    } as never);
    expect(minimal).toContain('kind: "person"');
    expect(minimal).toContain('id: "p1"');
    expect(minimal).toContain('# p1');

    const empty = await renderer.render(null as never);
    expect(empty).toContain('---');

    const withEdge = await renderer.render({
      kind: 'person',
      id: 'p1',
      fields: {},
      outboundEdges: [{ type: 'rel', to: 'x', from: 'p1' }],
    } as never);
    expect(withEdge).toContain('**rel**');

    const indexEmpty = await renderer.renderIndex({} as never);
    expect(indexEmpty).toContain('# 📚 知识库索引');
    expect(indexEmpty).toContain('| 类型 | 数量 |');

    const indexBadDate = await renderer.renderIndex({
      byKind: { person: 1 },
      recentEdits: [{ id: 'a', title: 'A', updatedAt: Number.NaN }],
    });
    expect(indexBadDate).toContain('| person | 1 |');
  });
});
