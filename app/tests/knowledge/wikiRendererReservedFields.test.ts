/**
 * WikiRenderer 保留 frontmatter 字段不被实体 fields 覆盖回归（issue #2525）。
 */
import { describe, expect, it } from 'bun:test';
import { parseKnowledgeFrontmatter } from '@openliri/knowledge/frontmatter';
import { WikiRenderer } from '@openliri/knowledge/wiki/WikiRenderer';

describe('WikiRenderer 保留 frontmatter 字段（issue #2525）', () => {
  it('fields 中 id/kind/时间戳/边计数字段被跳过，实体元数据不被覆盖', async () => {
    const renderer = new WikiRenderer();
    const rendered = await renderer.render({
      kind: 'note',
      id: 'real-id',
      fields: {
        id: 'field-id',
        kind: 'field-kind',
        title: 'T',
        created_at: '2000-01-01T00:00:00.000Z',
        updated_at: '2000-01-01T00:00:00.000Z',
        inbound_edges: 99,
        outbound_edges: 99,
        note: 'keep-me',
      },
    });
    const { frontmatter } = parseKnowledgeFrontmatter(rendered);
    expect(frontmatter.id).toBe('real-id');
    expect(frontmatter.kind).toBe('note');
    expect(frontmatter.title).toBe('T');
    expect(frontmatter.note).toBe('keep-me');
    expect(rendered).not.toContain('field-id');
    expect(rendered).not.toContain('field-kind');
    expect(rendered.match(/^id:/gm)).toHaveLength(1);
    expect(rendered.match(/^kind:/gm)).toHaveLength(1);
  });
});
