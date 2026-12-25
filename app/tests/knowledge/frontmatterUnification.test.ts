/**
 * 知识库统一 frontmatter 解析回归（P2-05）
 */
import { describe, it, expect } from 'bun:test';
import { parseKnowledgeFrontmatter } from '@openliri/knowledge/frontmatter';

describe('parseKnowledgeFrontmatter', () => {
  it('YAML 保真：引号内冒号、多行 tags、CRLF 均正确解析', () => {
    const raw =
      '---\r\ntitle: "a: b"\r\ntags:\r\n  - alpha\r\n  - beta\r\nscore: 3\r\n---\r\n正文内容';
    const { frontmatter, body } = parseKnowledgeFrontmatter(raw);

    expect(frontmatter.title).toBe('a: b');
    expect(frontmatter.tags).toBe('alpha, beta');
    expect(frontmatter.score).toBe('3');
    expect(body).toContain('正文内容');
    expect(body).not.toContain('---');
  });

  it('无 frontmatter 时返回空字段与原文正文', () => {
    const { frontmatter, body } = parseKnowledgeFrontmatter('# 标题\n正文');
    expect(frontmatter).toEqual({});
    expect(body).toContain('# 标题');
  });
});
