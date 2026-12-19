/**
 * OFF-19（2026-12-19）：htmlToMarkdown 对 data:image 的处理回归。
 * 不内联 base64，但保留可读占位（有 alt 用 alt）。
 */
import { describe, expect, it } from 'bun:test';
import { htmlToMarkdown } from '@openliri/infra/media/doc/htmlMarkdown';

describe('htmlToMarkdown · 图片处理（OFF-19）', () => {
  it('data:image 不内联 base64，输出可读占位标记', () => {
    const md = htmlToMarkdown(
      '<p>前文</p><img src="data:image/png;base64,AAAA" alt="架构图" /><img src="data:image/png;base64,BBBB" />'
    );
    expect(md).toContain('前文');
    expect(md).toContain('[图片: 架构图]');
    expect(md).toContain('[图片]');
    expect(md).not.toContain('base64');
  });

  it('普通 URL 图片仍输出 Markdown 图片语法', () => {
    const md = htmlToMarkdown(
      '<img src="https://example.com/a.png" alt="图" />'
    );
    expect(md).toContain('![图](https://example.com/a.png)');
  });
});
