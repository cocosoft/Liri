/**
 * doc_generate 模板链路回归（2026-12-19 OFF-01）。
 *
 * 修复前：
 *  - 工具只传 title/content/date/author，而模板需要 projectName/tasks/... ⇒ 生成空壳；
 *  - `content_file` 场景传 `content: params.content`（undefined）⇒ 忽略文件正文；
 *  - 模板首行 `_common/_zh-fonts` 的 `<style>` 被当正文写进文档；
 *  - Handlebars 默认转义把 `& < > " '` 变成 HTML 实体进入 Markdown。
 */
import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TemplateEngine } from '@openliri/office/doc/template/TemplateEngine';
import Handlebars from 'handlebars';
import { DocGenerateTool } from '@openliri/tool-office';

const CTX = {} as never;

describe('TemplateEngine / doc_generate 模板渲染', () => {
  let dir = '';
  const prevHome = process.env.LIRI_HOME;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'doc-template-'));
    process.env.LIRI_HOME = dir;
  });

  afterAll(() => {
    if (prevHome === undefined) delete process.env.LIRI_HOME;
    else process.env.LIRI_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  });

  it('以 title/content 渲染：包含正文、不转义、不注入 CSS 空壳', () => {
    const engine = new TemplateEngine();
    const content = '正文含 & < > " \' 字符';
    const rendered = engine.render('weekly-report', {
      title: 'Q4 周报 & <汇报>',
      content,
      date: '2026-12-19',
      author: 'Liri AI',
    });

    expect(rendered).toContain('周报 — Q4 周报 & <汇报>');
    expect(rendered).toContain(content);
    expect(rendered).not.toContain('_common/_zh-fonts');
    expect(rendered).not.toContain('<style>');
    expect(rendered).not.toContain('body {');
    expect(rendered).not.toContain('&amp;');
    expect(rendered).not.toContain('&lt;');
    // 未提供结构化字段时不输出空节
    expect(rendered).not.toContain('本周工作总结');
  });

  it('结构化字段模式仍可用（tasks 非空时输出对应章节）', () => {
    const engine = new TemplateEngine();
    const rendered = engine.render('weekly-report', {
      projectName: '项目A',
      date: '2026-12-19',
      author: '张三',
      department: '平台组',
      tasks: [{ title: '任务一', progress: '80%', output: '文档' }],
    });
    expect(rendered).toContain('周报 — 项目A');
    expect(rendered).toContain('本周工作总结');
    expect(rendered).toContain('### 任务一');
    expect(rendered).not.toContain('_common/_zh-fonts');
  });

  it('doc_generate(template + content_file) 使用文件正文，不忽略 content_file', async () => {
    const sourcePath = join(dir, 'source.md');
    writeFileSync(sourcePath, '正文来自文件 & <测试>\n- 要点一', 'utf-8');

    const tool = new DocGenerateTool();
    const r = await tool.execute(
      {
        title: '模板周报 & <Q4>',
        template: 'weekly-report',
        content_file: sourcePath,
        type: 'html',
      },
      CTX
    );
    expect(r.success).toBe(true);
    const filePath = (r.data as { filePath: string }).filePath;
    expect(filePath.startsWith(dir)).toBe(true);

    const html = readFileSync(filePath, 'utf-8');
    expect(html).toContain('正文来自文件 &amp; &lt;测试&gt;');
    expect(html).toContain('要点一');
    expect(html).toContain('周报 — 模板周报 &amp; &lt;Q4&gt;');
    expect(html).not.toContain('_common/_zh-fonts');
    expect(html).not.toContain('&lt;style&gt;');
    // T2-2：成功回执统一说明产物去向与项目交付方式
    expect(r.output).toContain('~/.pyapp/output/');
    expect(r.output).toContain('write_project_file');
  });

  it('OFF-19：模板 partials 注册在独立实例，不污染全局 Handlebars', () => {
    const engine = new TemplateEngine();
    const rendered = engine.render('weekly-report', {
      title: '隔离测试',
      content: '正文',
      date: '2026-12-19',
      author: 'Liri AI',
    });
    expect(rendered).toContain('隔离测试');
    expect(
      (Handlebars.partials as Record<string, unknown>)['_common/_zh-fonts']
    ).toBeUndefined();
  });
});
