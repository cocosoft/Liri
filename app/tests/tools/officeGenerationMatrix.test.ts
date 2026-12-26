/**
 * Phase 2 T2-3：办公生成测试矩阵补齐。
 *
 * 覆盖：
 * - 4 模板 × 4 格式（docx/xlsx/pptx/html）经模板渲染 + 原生生成器产出，结构校验与回读；
 * - Windows 路径含空格 + 标题/正文含 `|`（Markdown 表格）经 doc_generate 生成不报错、文件名已清洗。
 */
import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { TemplateEngine } from '@openliri/office/doc/template/TemplateEngine';
import {
  DocGenerateTool,
  createNativeDocx,
  createNativeHtml,
  createNativePptx,
  createNativeXlsx,
  createWithOfficeCLI,
  isOfficeCLIAvailable,
} from '@openliri/tool-office';
import { extractDocument } from '@openliri/infra/media/doc/documentReadService';
import { validateOoxmlBuffer } from '@openliri/infra/media/doc/officeOoxmlValidation';
import { renderGeneratedDocumentVisualCheck } from '@openliri/infra/media/doc/documentVisualCheck';
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';

const TEMPLATES = [
  'weekly-report',
  'meeting-minutes',
  'tech-design',
  'prd',
] as const;

const FORMATS = ['docx', 'xlsx', 'pptx', 'html'] as const;

describe('Phase 2 T2-3 办公生成矩阵与特殊路径', () => {
  let dir = '';
  let prevHome: string | undefined;

  beforeAll(() => {
    prevHome = process.env.LIRI_HOME;
    // 路径本身含空格，模拟 Windows 用户目录/项目路径空格场景
    dir = mkdtempSync(join(tmpdir(), 'office matrix '));
    process.env.LIRI_HOME = dir;
  });

  afterAll(() => {
    if (prevHome === undefined) delete process.env.LIRI_HOME;
    else process.env.LIRI_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  });

  it('4 模板 × 4 格式：模板渲染 + 原生生成 → 结构校验 + 回读正文', async () => {
    const engine = new TemplateEngine();
    for (const template of TEMPLATES) {
      for (const format of FORMATS) {
        const title = `${template} 报告`;
        const marker = `矩阵正文-${template}-${format}`;
        const content = `# 标题\n\n${marker}\n\n| 列A | 列B |\n|---|---|\n| 1 | 2 |`;
        const rendered = engine.render(template, {
          title,
          content,
          date: '2026-12-19',
          author: 'Liri AI',
        });
        expect(rendered).toContain(marker);
        expect(rendered).not.toContain('_common/_zh-fonts');

        const out =
          format === 'docx'
            ? createNativeDocx(title, rendered, dir)
            : format === 'xlsx'
              ? createNativeXlsx(title, rendered, dir)
              : format === 'pptx'
                ? createNativePptx(title, rendered, dir)
                : createNativeHtml(title, rendered, dir);

        expect(statSync(out.filePath).size).toBeGreaterThan(0);
        if (format === 'html') {
          const html = readFileSync(out.filePath, 'utf-8');
          expect(html).toContain(marker);
        } else {
          const validated = validateOoxmlBuffer(readFileSync(out.filePath), {
            format,
          });
          expect({
            template,
            format,
            valid: validated.valid,
            issues: validated.issues.map((i) => i.code),
          }).toEqual({ template, format, valid: true, issues: [] });
          const extracted = await extractDocument(out.filePath);
          expect(extracted.markdown ?? extracted.text).toContain(marker);
        }
      }
    }
  }, 60000);

  it('doc_generate：输出路径含空格、标题与正文含 | 时不失败且文件名已清洗', async () => {
    const tool = new DocGenerateTool();
    const r = await tool.execute(
      {
        title: 'Q4 计划 | 含 空格',
        content:
          '# 标题\n\n| 列A | 列B |\n|---|---|\n| 1 | 2 |\n\n标记：路径含空格与竖线',
        type: 'docx',
      },
      {} as never
    );
    expect(r.success).toBe(true);
    const filePath = (r.data as { filePath: string }).filePath;
    expect(filePath.startsWith(dir)).toBe(true);
    const fileName = basename(filePath);
    expect(fileName).not.toContain('|');
    expect(fileName).not.toContain(' ');
    expect(statSync(filePath).size).toBeGreaterThan(0);

    const validated = validateOoxmlBuffer(readFileSync(filePath), {
      format: 'docx',
    });
    expect(validated.valid).toBe(true);
    // 2026-12-21：Markdown 表格必须渲染为真实 Word 表格（不得退化为原始 `|` 文本）
    const docXml = ZipArchive.open(readFileSync(filePath)).readText(
      'word/document.xml'
    );
    expect(docXml).toContain('<w:tbl>');
    expect(docXml).not.toContain('| 列A |');
    const extracted = await extractDocument(filePath);
    expect(extracted.markdown ?? extracted.text).toContain('路径含空格与竖线');
  }, 60000);

  it('doc_generate：docx/xlsx/pptx 生成结果附带 document_render 视觉检查提示', async () => {
    const tool = new DocGenerateTool();
    for (const type of ['docx', 'xlsx', 'pptx'] as const) {
      const r = await tool.execute(
        { title: `视觉检查-${type}`, content: '# 页\n\n正文内容', type },
        {} as never
      );
      expect(r.success).toBe(true);
      expect(String(r.output ?? '')).toContain('document_render');
      expect(String(r.output ?? '')).toContain('attachToContext=true');
      expect(String(r.output ?? '')).toContain('不得判 PASS');
    }
  }, 60000);

  it('doc_generate：visual_check=true 渲染第 1 页并给出视觉检查结论（缺引擎如实未执行）', async () => {
    const tool = new DocGenerateTool();
    const r = await tool.execute(
      {
        title: '自动视觉检查',
        content: '# 页\n\n正文内容',
        type: 'xlsx',
        visual_check: true,
      },
      {} as never
    );
    expect(r.success).toBe(true);
    const output = String(r.output ?? '');
    expect(output).toContain('视觉检查');
    if (output.includes('已渲染第 1 页')) {
      expect(Array.isArray(r.images) && r.images.length > 0).toBe(true);
    } else {
      expect(output).toContain('视觉检查未执行');
    }
  }, 60000);

  it('自动视觉检查：渲染超时快速返回未执行（不阻塞工具）', async () => {
    const docx = createNativeDocx('超时测试', '# 标题\n\n正文', dir).filePath;
    const started = Date.now();
    const outcome = await renderGeneratedDocumentVisualCheck(docx, {
      timeoutMs: 300,
    });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(outcome.images).toHaveLength(0);
    expect(outcome.note).toContain('视觉检查未执行');
  }, 15000);

  it('officecli 富 Markdown：表/流程图/公式/代码渲染为原生元素（2026-12-21）', async () => {
    if (!(await isOfficeCLIAvailable())) return;
    const rich = [
      '# 富内容',
      '',
      '| 列A | 列B |',
      '|---|---|',
      '| 1 | 2 |',
      '',
      '行内公式 $E = mc^2$。',
      '',
      '$$',
      '\\frac{a}{b} = \\sqrt{x^2 + y^2}',
      '$$',
      '',
      '```python',
      'def f():',
      '    return 1',
      '```',
      '',
      '```mermaid',
      'flowchart TD',
      '  A[开始] -->|是| B[结束]',
      '```',
    ].join('\n');
    const outDir = join(dir, 'rich');
    const docx = await createWithOfficeCLI('rich-doc', rich, 'docx', outDir);
    const docxZip = ZipArchive.open(readFileSync(docx.filePath));
    const docxXml = docxZip.readText('word/document.xml');
    expect(docxXml).toContain('<w:tbl');
    expect(docxXml).toMatch(/<m:oMath[\s>]/);
    expect(docxXml).toMatch(/<w:drawing/);
    expect(docxXml).toContain('Consolas');
    expect(docxXml).toContain('<w:vanish/>');
    expect(docxXml).not.toContain('```');
    expect(docxXml).not.toContain('LIRIMATHPLACEHOLDER');
    expect(docxXml).not.toContain('$E = mc^2$');

    const pptx = await createWithOfficeCLI('rich-deck', rich, 'pptx', outDir);
    const pptxZip = ZipArchive.open(readFileSync(pptx.filePath));
    const presentationRels = pptxZip.readText(
      'ppt/_rels/presentation.xml.rels'
    );
    expect(presentationRels).not.toMatch(/Target="\/ppt\//);
    const slidesXml = pptxZip
      .names()
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
      .map((name) => pptxZip.readText(name))
      .join('\n');
    expect(slidesXml).toContain('<a:tbl');
    expect(slidesXml).toMatch(/<m:oMath[\s>]/);
    expect(slidesXml).toContain('Consolas');
    expect(slidesXml).toMatch(/开始|<a:blip|<p:grpSp/);
    expect(slidesXml).not.toContain('```');
    expect(slidesXml).not.toContain('LIRIMATHPLACEHOLDER');
    expect(slidesXml).not.toContain('$E = mc^2$');
    // Windows 上 officecli 富内容单跑约 57s，整文件约 106s；全量并行时需留足余量
  }, 240000);
});
