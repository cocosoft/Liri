/**
 * Phase 0 办公生成器回归（OFF-04 / OFF-06）。
 *
 * 覆盖：
 * - 原生 xlsx：分隔行跳过、空单元格列位、数值类型、公式 `<f>`；
 * - 原生 docx：真实表格、行内粗斜体、图片 media + drawing；
 * - 原生 pptx：多页、要点/表格/图片；
 * - doc_pipeline：pptx 页分隔、要点不重复、嵌套节点占位符递归。
 */
import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as XLSX from 'xlsx';
import {
  createNativeDocx,
  createNativeHtml,
  createNativePptx,
  createNativeXlsx,
  countPptxSlides,
  extractInlineMath,
  latexToUnicode,
  mermaidToReadableLines,
  parseMarkdownBlocks,
  stripMarkdownInline,
} from '@openliri/tool-office';
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { extractDocument } from '@openliri/infra/media/doc/documentReadService';
import {
  buildOutline,
  compose,
  fillContent,
} from '@openliri/office/doc/workflow/DocWorkflow';

const PNG_1X1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nXQAAAAASUVORK5CYII=';

describe('Phase 0 原生生成器与 doc_pipeline 修复', () => {
  let dir = '';
  let pngPath = '';

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-gen-'));
    pngPath = join(dir, 'logo.png');
    writeFileSync(pngPath, Buffer.from(PNG_1X1, 'base64'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('原生 xlsx：数字为数值、公式写入 <f>、空单元格不导致列错位、分隔行不成数据', () => {
    const out = createNativeXlsx(
      '销售',
      '| 名称 | 金额 | 备注 |\n' +
        '|---|---|---|\n' +
        '| A | 100 | |\n' +
        '| B | =SUM(B2:B2) | 说明 |',
      dir
    );
    const wb = XLSX.read(readFileSync(out.filePath), {
      type: 'buffer',
      cellFormula: true,
    });
    const sheet = wb.Sheets[wb.SheetNames[0]!]!;
    expect(sheet['B2']?.t).toBe('n');
    expect(sheet['B2']?.v).toBe(100);
    expect(sheet['B3']?.f).toBe('SUM(B2:B2)');
    expect(sheet['C2']).toBeUndefined();
    expect(sheet['C3']?.v).toBe('说明');

    const zip = ZipArchive.open(readFileSync(out.filePath));
    const xml = zip.readText('xl/worksheets/sheet1.xml');
    expect(xml).not.toContain('---');
    expect(xml).toContain('<f>SUM(B2:B2)</f>');
  });

  it('原生 docx：表格/粗斜体/图片 media + drawing 均保留', async () => {
    const out = createNativeDocx(
      '报告',
      '# 标题\n\n正文 **加粗** 和 *斜体*\n\n' +
        '| A | B |\n|---|---|\n| 1 | 2 |\n\n' +
        `![图](${pngPath})`,
      dir
    );
    const zip = ZipArchive.open(readFileSync(out.filePath));
    expect(zip.names()).toContain('word/media/image1.png');
    const xml = zip.readText('word/document.xml');
    expect(xml).toContain('<w:tbl>');
    expect(xml).toContain('<w:drawing>');
    expect(xml).toContain('<w:b/>');
    expect(xml).toContain('<w:i/>');
    expect(xml).not.toContain('![图]');

    const extracted = await extractDocument(out.filePath);
    expect(extracted.text).toContain('标题');
    expect(extracted.markdown).toContain('加粗');
    // 表头在 docx 内加粗，mammoth 还原为 Markdown 时会带 ** 标记
    expect(extracted.markdown).toContain('**A**');
    expect(extracted.markdown).toContain('| 1 | 2 |');
  });

  it('原生 pptx：多页、要点/表格/图片，幻灯片计数正确', async () => {
    const out = createNativePptx(
      '演示',
      '# 第一页\n- 要点A\n- 要点B\n\n' +
        '| C | D |\n|---|---|\n| 1 | 2 |\n\n---\n\n' +
        `# 第二页\n内容C\n![图](${pngPath})`,
      dir
    );
    expect(countPptxSlides(out.filePath)).toBe(2);
    const zip = ZipArchive.open(readFileSync(out.filePath));
    expect(zip.names().some((n) => /^ppt\/media\//.test(n))).toBe(true);

    const extracted = await extractDocument(out.filePath);
    expect(extracted.pagesText).toHaveLength(2);
    expect(extracted.pagesText![0]).toContain('第一页');
    expect(extracted.pagesText![0]).toContain('要点A');
    expect(extracted.pagesText![0]).toContain('C');
    expect(extracted.pagesText![1]).toContain('第二页');
    expect(extracted.pagesText![1]).toContain('内容C');
  });

  it('原生 pptx 富内容：标题居中、文本与表格/图片不重叠', () => {
    const md =
      '# 端到端富内容验证\n\n' +
      '正文包含 **粗体**、*斜体*、inline code、链接 Liri，行内公式 $E = mc^2$ 结束。\n\n' +
      '表格\n\n| 区域 | Q1 | Q2 |\n|---|---|---|\n| 华东 | 100 | 200 |\n| 华南 | 150 | 180 |\n\n' +
      '块级公式\n\n$$\n\\frac{a}{b} = \\sqrt{x^2 + y^2}\n$$\n\n' +
      '行内复杂公式 $\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}$ 结束。\n\n' +
      '代码块\n\n```python\ndef hello():\n    print("hi")\n```\n\n' +
      '流程图\n\n```mermaid\nflowchart TD\n  A[开始] -->|是| B{判断}\n  B --> C[结束]\n```';
    const out = createNativePptx('端到端富内容验证', md, dir);
    expect(countPptxSlides(out.filePath)).toBeGreaterThan(1);
    const zip = ZipArchive.open(readFileSync(out.filePath));
    const slideXmls = zip
      .names()
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
      .map((name) => zip.readText(name));
    for (const xml of slideXmls) {
      expect(xml).toContain('<a:pPr algn="ctr"/>');
      const content =
        /name="Content"[\s\S]*?<a:off x="\d+" y="(\d+)"\/><a:ext cx="\d+" cy="(\d+)"/.exec(
          xml
        );
      const table = /<p:graphicFrame>[\s\S]*?<a:off x="\d+" y="(\d+)"\/>/.exec(
        xml
      );
      if (content && table) {
        expect(Number(table[1])).toBeGreaterThanOrEqual(
          Number(content[1]) + Number(content[2])
        );
      }
    }
  });

  it('Markdown 高级块解析：围栏不误判表格，行内公式与货币区分', () => {
    const md = [
      '| A | B |',
      '|---|---|',
      '| 1 | 2 |',
      '',
      '```mermaid',
      'flowchart LR',
      '  A[开始] -->|是| B[判断]',
      '  B --> C[结束]',
      '```',
      '',
      '$$',
      'E = mc^2',
      '$$',
      '',
      '价格 $5 和 $10，公式 $x^2$，代码 `$not$`。',
    ].join('\n');
    const blocks = parseMarkdownBlocks(md);
    expect(blocks.map((b) => b.type)).toEqual([
      'table',
      'mermaid',
      'math',
      'paragraph',
    ]);
    const extracted = extractInlineMath(
      '价格 $5 和 $10，公式 $x^2$，代码 `$not$`。'
    );
    expect(extracted.formulas.map((f) => f.formula)).toEqual(['x^2']);
    expect(extracted.text).toContain('$5 和 $10');
    expect(extracted.text).toContain('`$not$`');
    const stripped = stripMarkdownInline('价格 $5 和 $10，公式 $x^2$');
    expect(stripped).toContain('$5 和 $10');
    expect(stripped).toContain('x²');
    expect(latexToUnicode('\\frac{a}{b} = \\sqrt{x^2 + y^2}')).toContain(
      '(a)/(b)'
    );
    expect(latexToUnicode('\\frac{a}{b} = \\sqrt{x^2 + y^2}')).toContain('√');
    expect(latexToUnicode('\\alpha + \\beta \\cdot \\gamma')).toBe('α + β · γ');
    const readable = mermaidToReadableLines(
      'flowchart TD\n  A[开始] -->|是| B{判断}\n  B --> C[结束]'
    );
    expect(readable.join('\n')).toContain('开始');
    expect(readable.join('\n')).toContain('判断');
    expect(readable.join('\n')).toContain('→');
  });

  it('原生 docx/pptx/html：代码块/流程图/公式均渲染而非输出 Markdown 源码', () => {
    const md =
      '# 富内容\n\n正文 **加粗** 与行内公式 $E = mc^2$。\n\n' +
      '| 列A | 列B |\n|---|---|\n| 1 | 2 |\n\n' +
      '$$\n\\frac{a}{b} = \\sqrt{x^2 + y^2}\n$$\n\n' +
      '```python\ndef hello():\n    print("hi")\n```\n\n' +
      '```mermaid\nflowchart TD\n  A[开始] -->|是| B{判断}\n  B --> C[结束]\n```';

    const docx = createNativeDocx('原生富内容', md, dir);
    const docxXml = ZipArchive.open(readFileSync(docx.filePath)).readText(
      'word/document.xml'
    );
    expect(docxXml).toContain('<w:tbl>');
    expect(docxXml).toContain('Consolas');
    expect(docxXml).toContain('√');
    expect(docxXml).toContain('开始');
    expect(docxXml).not.toContain('```');
    expect(docxXml).not.toContain('$E = mc^2$');
    expect(docxXml).not.toContain('\\frac');

    const pptx = createNativePptx('原生富内容', md, dir);
    const pptxZip = ZipArchive.open(readFileSync(pptx.filePath));
    const pptxXml = pptxZip
      .names()
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
      .map((name) => pptxZip.readText(name))
      .join('\n');
    expect(pptxXml).toContain('<a:tbl');
    expect(pptxXml).toContain('Consolas');
    expect(pptxXml).toContain('开始');
    expect(pptxXml).not.toContain('```');
    expect(pptxXml).not.toContain('$E = mc^2$');
    expect(pptxXml).not.toContain('\\frac');

    const html = createNativeHtml('原生富内容', md, dir);
    const htmlText = readFileSync(html.filePath, 'utf-8');
    expect(htmlText).toContain('<table>');
    expect(htmlText).toContain('<pre><code class="language-python">');
    expect(htmlText).toContain('class="mermaid"');
    expect(htmlText).toContain('class="math-display"');
    expect(htmlText).toContain('class="math-inline"');
    expect(htmlText).toContain('math-fallback');
    expect(htmlText).toContain('mermaid-fallback');
    expect(htmlText).toContain('<strong>加粗</strong>');
    expect(htmlText).not.toContain('```');
    expect(htmlText).not.toContain('**加粗**');
  });

  it('doc_pipeline pptx：每节点一页、页间有 ---、要点不重复、嵌套占位符递归', async () => {
    const outline = buildOutline({ topic: '季度汇报', format: 'pptx' }, [
      { id: 's1', kind: 'slide', title: '第一页', bullets: ['要点A', '要点B'] },
      { id: 's2', kind: 'slide', title: '第二页', bullets: ['要点C'] },
    ]);
    const filled = await fillContent(outline, async (node) =>
      (node.bullets ?? []).join('\n')
    );
    let captured = '';
    await compose(filled, async (params) => {
      captured = params.content;
      return { filePath: '/tmp/out.pptx', format: 'pptx' };
    });

    expect(captured).toContain('\n---\n');
    expect(captured.split('要点A')).toHaveLength(2); // 仅出现一次
    expect(captured).not.toContain('## 第一页');

    const out = createNativePptx('季度汇报', captured, dir);
    expect(countPptxSlides(out.filePath)).toBe(2);
    const extracted = await extractDocument(out.filePath);
    expect(extracted.pagesText![0]).toContain('第一页');
    expect(extracted.pagesText![1]).toContain('第二页');

    const nested = buildOutline({ topic: '嵌套', format: 'docx' }, [
      {
        id: 'parent',
        kind: 'section',
        title: '父',
        imageHint: '父图',
        children: [
          { id: 'child', kind: 'section', title: '子', imageHint: '子图' },
        ],
      },
    ]);
    expect(nested.nodes[0]?.placeholder).toBeDefined();
    expect(nested.nodes[0]?.children?.[0]?.placeholder).toBeDefined();
  });
});
