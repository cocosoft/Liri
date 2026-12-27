/**
 * Issue #1654：WikiRenderer.renderIndex 过滤非法 recentEdits。
 */
import { describe, expect, it } from 'bun:test';
import { WikiRenderer } from '@openliri/knowledge/wiki/WikiRenderer';

describe('WikiRenderer renderIndex 非法编辑过滤', () => {
  it('非法 recentEdits 不输出断链；正常条目保留', async () => {
    const md = await new WikiRenderer().renderIndex({
      byKind: { person: 1 },
      recentEdits: [
        null as never,
        { id: 'a', title: 'A', updatedAt: Date.now() },
        { id: 123 as never, updatedAt: Date.now() },
      ],
    } as never);
    expect(md).toContain('| [[a]] |');
    expect(md).not.toContain('[[undefined]]');
    expect(md).not.toContain('[[123]]');
    expect(md).toContain('# 📚 知识库索引');
  });
});
