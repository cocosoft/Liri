/**
 * Phase 2 HTML→Markdown 归一回归（2026-12-21）。
 *
 * 唯一实现：`@openliri/infra/media/doc/htmlMarkdown`（零依赖）。
 * 覆盖原 cheerio 实现的关键行为：噪声标签剔除、代码语言、选项、列表/表格、复选框。
 */
import { describe, expect, it } from 'bun:test';
import { htmlToMarkdown } from '@openliri/infra/media/doc/htmlMarkdown';

describe('htmlToMarkdown · 噪声剔除与结构', () => {
  it('剔除 script/style/nav/footer/aside 与 class=sidebar/nav/menu', () => {
    const md = htmlToMarkdown(
      '<html><head><style>.x{color:red}</style><script>alert(1)</script></head>' +
        '<body><nav>导航</nav><div class="sidebar">侧栏</div><p>正文</p>' +
        '<footer>页脚</footer><aside>边栏</aside></body></html>'
    );
    expect(md).toContain('正文');
    for (const noise of [
      'alert',
      'color:red',
      '导航',
      '侧栏',
      '页脚',
      '边栏',
    ]) {
      expect(md).not.toContain(noise);
    }
  });

  it('pre>code 保留 language 类语言标记；复选框输出 [x]/[ ]', () => {
    const md = htmlToMarkdown(
      '<pre><code class="language-ts">const a = 1;</code></pre>' +
        '<p><input type="checkbox" checked /> 完成 <input type="checkbox" /> 未完成</p>'
    );
    expect(md).toContain('```ts\nconst a = 1;\n```');
    expect(md).toContain('[x] 完成 [ ] 未完成');
  });

  it('表格、定义列表与无序列表保持可读', () => {
    const md = htmlToMarkdown(
      '<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>' +
        '<dl><dt>术语</dt><dd>解释</dd></dl><ul><li>项一</li><li>项二</li></ul>'
    );
    expect(md).toContain('| A | B |');
    expect(md).toContain('| --- | --- |');
    expect(md).toContain('**术语**');
    expect(md).toContain(': 解释');
    expect(md).toContain('- 项一');
  });
});

describe('htmlToMarkdown · 兼容旧 MarkdownifyOptions', () => {
  it('支持 setext 标题、自定义列表/强调符、引用式链接与缩进代码块', () => {
    const md = htmlToMarkdown(
      '<h1>标题</h1><p><strong>粗</strong> <em>斜</em> <a href="https://e.test/a b">链</a></p>' +
        '<ul><li>项</li></ul><pre><code>x = 1</code></pre>',
      {
        headingStyle: 'setext',
        bulletListMarker: '*',
        emDelimiter: '_',
        strongDelimiter: '__',
        linkStyle: 'referenced',
        codeBlockStyle: 'indented',
      }
    );
    expect(md).toContain('标题\n===');
    expect(md).toContain('__粗__');
    expect(md).toContain('_斜_');
    expect(md).toContain('[链][1]');
    expect(md).toContain('[1]: https://e.test/a%20b');
    expect(md).toContain('* 项');
    expect(md).toContain('    x = 1');
  });
});
