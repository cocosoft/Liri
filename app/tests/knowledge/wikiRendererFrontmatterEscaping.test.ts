/**
 * Issue #1311：WikiRenderer frontmatter 字符串 YAML 安全转义。
 */
import { describe, expect, it } from 'bun:test';
import { parseKnowledgeFrontmatter } from '@openliri/knowledge/frontmatter';
import { WikiRenderer } from '@openliri/knowledge/wiki/WikiRenderer';

describe('WikiRenderer frontmatter 转义', () => {
  it('特殊字符串字段解析后保持原值，正常渲染结构不回归', async () => {
    const renderer = new WikiRenderer();
    const rendered = await renderer.render({
      kind: 'person',
      id: 'p:1',
      fields: {
        title: '[Title]',
        note: 'null',
        flow: '[1, 2]',
        multi: 'line1\nline2',
      },
    });
    const { frontmatter } = parseKnowledgeFrontmatter(rendered);
    expect(frontmatter.id).toBe('p:1');
    expect(frontmatter.kind).toBe('person');
    expect(frontmatter.title).toBe('[Title]');
    expect(frontmatter.note).toBe('null');
    expect(frontmatter.flow).toBe('[1, 2]');
    expect(frontmatter.multi).toBe('line1\nline2');
    expect(rendered).toContain('# [Title]');

    const index = await renderer.renderIndex({
      byKind: { person: 1 },
      recentEdits: [],
    });
    expect(index).toContain('## 按类型统计');
  });
});
