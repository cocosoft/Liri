/**
 * PDF → Office（docx / xlsx / pptx）转换。
 * 使用最小文本层 PDF（标准 Helvetica，文本 + 2 列表格 + 2 页）验证结构重建与内容不丢。
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as XLSX from 'xlsx';
import {
  PDF_OFFICE_FIDELITY_NOTE,
  FileConvertTool,
  buildPdfSlidesMarkdown,
  buildPdfStructuredMarkdown,
  buildPdfXlsxSheets,
  convertPdfToOffice,
  extractPdfStructuredPages,
  type PdfStructuredPage,
} from '@openliri/tool-office';
import { extractDocument } from '@openliri/infra/media/doc/documentReadService';

interface PdfTextItem {
  text: string;
  x: number;
  y: number;
  size?: number;
}

function escapePdfText(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function buildTextPdf(pages: PdfTextItem[][]): Buffer {
  const objects: string[] = [];
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  const pageIds = pages.map((_, index) => 4 + index * 2);
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  pages.forEach((items, index) => {
    const pageId = 4 + index * 2;
    const contentId = pageId + 1;
    const ops = items
      .map(
        (item) =>
          `BT /F1 ${item.size ?? 12} Tf 1 0 0 1 ${item.x} ${item.y} Tm (${escapePdfText(item.text)}) Tj ET`
      )
      .join('\n');
    objects[pageId] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`;
    objects[contentId] =
      `<< /Length ${Buffer.byteLength(ops, 'latin1')} >>\nstream\n${ops}\nendstream`;
  });
  const totalObjects = 3 + pages.length * 2;
  let pdf = '%PDF-1.4\n';
  const offsets = new Array<number>(totalObjects + 1).fill(0);
  for (let n = 1; n <= totalObjects; n++) {
    offsets[n] = Buffer.byteLength(pdf, 'latin1');
    pdf += `${n} 0 obj\n${objects[n]}\nendobj\n`;
  }
  const xrefStart = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${totalObjects + 1}\n0000000000 65535 f \n`;
  for (let n = 1; n <= totalObjects; n++) {
    pdf += `${String(offsets[n]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

const SAMPLE_PDF = buildTextPdf([
  [
    { text: 'Quarterly Report', x: 50, y: 790, size: 14 },
    { text: 'Summary paragraph', x: 50, y: 760 },
    { text: 'Name', x: 50, y: 720 },
    { text: 'Qty', x: 250, y: 720 },
    { text: 'A', x: 50, y: 705 },
    { text: '10', x: 250, y: 705 },
    { text: 'B', x: 50, y: 690 },
    { text: '20', x: 250, y: 690 },
  ],
  [
    { text: 'Next Page', x: 50, y: 790, size: 14 },
    { text: 'Second page body', x: 50, y: 760 },
  ],
]);

const emptyPage: PdfStructuredPage = {
  pageNumber: 1,
  width: 595,
  height: 842,
  elements: [
    { kind: 'text', y: 10, text: 'Title' },
    { kind: 'text', y: 30, text: 'Body line' },
    {
      kind: 'table',
      y: 50,
      rows: [
        ['A', 'B'],
        ['a|b', '2'],
      ],
    },
  ],
};

describe('pdfToOffice 纯函数', () => {
  it('buildPdfStructuredMarkdown：渲染 Markdown 表格并转义单元格竖线', () => {
    const md = buildPdfStructuredMarkdown([emptyPage]);
    expect(md).toContain('Title');
    expect(md).toContain('Body line');
    expect(md).toContain('| A | B |');
    expect(md).toContain('| --- | --- |');
    expect(md).toContain('| a\\|b | 2 |');
  });

  it('buildPdfSlidesMarkdown：每页以首行作标题，页间用 --- 分页', () => {
    const second: PdfStructuredPage = {
      pageNumber: 2,
      width: 595,
      height: 842,
      elements: [{ kind: 'text', y: 10, text: 'Second Slide' }],
    };
    const md = buildPdfSlidesMarkdown([emptyPage, second]);
    expect(md).toContain('# Title');
    expect(md).toContain('# Second Slide');
    expect(md).toContain('\n\n---\n\n');
    expect(md).toContain('| A | B |');
  });

  it('buildPdfXlsxSheets：每页一个工作表，表格保留二维行列', () => {
    const sheets = buildPdfXlsxSheets([emptyPage]);
    expect(sheets[0]?.name).toBe('Page1');
    const rows = sheets[0]?.rows ?? [];
    expect(rows.some((row) => row[0] === 'Title')).toBe(true);
    expect(rows.some((row) => row[0] === 'A' && row[1] === 'B')).toBe(true);
    expect(rows.some((row) => row[0] === 'a|b' && row[1] === '2')).toBe(true);
  });
});

describe('PDF → Office 真实转换', () => {
  let dir = '';
  let pdfPath = '';
  const prevHome = process.env.LIRI_HOME;
  const prevUserDataDir = process.env.LIRI_DATA_DIR;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'pdf-to-office-'));
    process.env.LIRI_HOME = dir;
    delete process.env.LIRI_DATA_DIR;
    pdfPath = join(dir, 'report.pdf');
    writeFileSync(pdfPath, SAMPLE_PDF);
  });

  afterAll(() => {
    if (prevHome === undefined) delete process.env.LIRI_HOME;
    else process.env.LIRI_HOME = prevHome;
    if (prevUserDataDir === undefined) delete process.env.LIRI_DATA_DIR;
    else process.env.LIRI_DATA_DIR = prevUserDataDir;
    rmSync(dir, { recursive: true, force: true });
  });

  it('extractPdfStructuredPages：识别标题/正文/2 列表格与分页', async () => {
    const pages = await extractPdfStructuredPages(pdfPath);
    expect(pages).toHaveLength(2);
    const table = pages[0]?.elements.find(
      (element) => element.kind === 'table'
    );
    expect(table?.kind).toBe('table');
    if (table?.kind === 'table') {
      expect(table.rows).toEqual([
        ['Name', 'Qty'],
        ['A', '10'],
        ['B', '20'],
      ]);
    }
    const texts = pages[0]?.elements
      .filter((element) => element.kind === 'text')
      .map((element) => (element.kind === 'text' ? element.text : ''));
    expect(texts).toEqual(['Quarterly Report', 'Summary paragraph']);
  });

  it('PDF → docx：正文/标题/表格内容可被再次抽取', async () => {
    const out = await convertPdfToOffice(pdfPath, 'docx', {
      outputDir: join(dir, 'out-docx'),
      title: 'quarterly',
      cliAvailable: false,
    });
    expect(out.pageCount).toBe(2);
    expect(out.tableCount).toBe(1);
    expect(out.fileName).toBe('quarterly.docx');
    expect(existsSync(out.filePath)).toBe(true);
    const extracted = await extractDocument(out.filePath);
    for (const expected of [
      'Quarterly Report',
      'Summary paragraph',
      'Name',
      'Qty',
      '10',
      'Second page body',
    ]) {
      expect(extracted.text).toContain(expected);
    }
    expect(extracted.text).not.toContain('| ---');
  });

  it('PDF → xlsx：每页一个工作表，表格按真实单元格写入', async () => {
    const out = await convertPdfToOffice(pdfPath, 'xlsx', {
      outputDir: join(dir, 'out-xlsx'),
      title: 'quarterly',
    });
    expect(out.fileName).toBe('quarterly.xlsx');
    const workbook = XLSX.read(readFileSync(out.filePath), { type: 'buffer' });
    expect(workbook.SheetNames).toEqual(['Page1', 'Page2']);
    const rows = XLSX.utils.sheet_to_json<string[]>(workbook.Sheets.Page1, {
      header: 1,
    });
    expect(rows.some((row) => row[0] === 'Quarterly Report')).toBe(true);
    expect(rows.some((row) => row[0] === 'Name' && row[1] === 'Qty')).toBe(
      true
    );
    expect(rows.some((row) => row[0] === 'A' && row[1] === '10')).toBe(true);
  });

  it('PDF → pptx：每页生成幻灯片，内容可被再次抽取', async () => {
    const out = await convertPdfToOffice(pdfPath, 'pptx', {
      outputDir: join(dir, 'out-pptx'),
      title: 'quarterly',
      cliAvailable: false,
    });
    expect(out.pageCount).toBe(2);
    expect(out.tableCount).toBe(1);
    const extracted = await extractDocument(out.filePath);
    expect((extracted.pagesText ?? []).length).toBeGreaterThanOrEqual(2);
    expect(extracted.text).toContain('Quarterly Report');
    expect(extracted.text).toContain('Second page body');
  });

  it('FileConvertTool：target_format=xlsx 对 PDF 走 PDF→Office 并返回含保真提示的回执', async () => {
    const tool = new FileConvertTool();
    const r = await tool.execute(
      { file_path: pdfPath, target_format: 'xlsx' },
      {} as never
    );
    expect(r.success).toBe(true);
    const text = String(r.data);
    expect(text).toContain('转换完成:');
    expect(text).toContain(PDF_OFFICE_FIDELITY_NOTE);
    const outputPath = text.match(/→ (.+?)（/)?.[1];
    expect(outputPath).toBeTruthy();
    expect(existsSync(outputPath!)).toBe(true);
  });

  it('无文本层 PDF（扫描件/空白）⇒ fail-closed 且不产出 Office 文件', async () => {
    const blankPdf = join(dir, 'blank.pdf');
    writeFileSync(blankPdf, buildTextPdf([[]]));
    const outDir = join(dir, 'out-blank');
    await expect(
      convertPdfToOffice(blankPdf, 'docx', {
        outputDir: outDir,
        title: 'blank',
      })
    ).rejects.toThrow(/OCR/);
    expect(existsSync(join(outDir, 'blank.docx'))).toBe(false);

    const tool = new FileConvertTool();
    const r = await tool.execute(
      { file_path: blankPdf, target_format: 'docx' },
      {} as never
    );
    expect(r.success).toBe(false);
    expect(String(r.error)).toContain('OCR');
  });
});
