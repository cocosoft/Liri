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
  createNativePptx,
  createNativeXlsx,
  countPptxSlides,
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
