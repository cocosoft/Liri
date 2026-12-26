/**
 * Office 常用编辑（六批）：docx 段落格式扩展 / pptx 形状文本格式 / xlsx 单元格样式格式
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as XLSX from 'xlsx';
import { createOfficeEditTool } from '@openliri/office/doc/edit/OfficeEditTool';
import { extractDocument } from '@openliri/infra/media/doc/documentReadService';
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import {
  createNativeDocx,
  createNativePptx,
  createNativeXlsx,
} from '@openliri/tool-office';

function attrOf(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`).exec(tag);
  return match?.[1];
}

function blockInner(xml: string, tag: string): string {
  const match = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`).exec(xml);
  return match?.[1] ?? '';
}

function childElements(inner: string, tag: string): string[] {
  const re = new RegExp(
    `<${tag}\\b[^>]*\\/>|<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`,
    'g'
  );
  return inner.match(re) ?? [];
}

function getCellOpenTag(sheetXml: string, ref: string): string {
  const match = new RegExp(`<c\\b[^>]*\\br="${ref}"[^>]*>`).exec(sheetXml);
  return match?.[0] ?? '';
}

function getCellStyle(sheetXml: string, ref: string): number | undefined {
  const open = getCellOpenTag(sheetXml, ref);
  if (!open) return undefined;
  const raw = attrOf(open, 's');
  return raw === undefined ? undefined : Number(raw);
}

function getXf(stylesXml: string, index: number): string {
  const xfs = childElements(blockInner(stylesXml, 'cellXfs'), 'xf');
  return xfs[index] ?? '';
}

function getFont(stylesXml: string, index: number): string {
  const fonts = childElements(blockInner(stylesXml, 'fonts'), 'font');
  return fonts[index] ?? '';
}

function getFill(stylesXml: string, index: number): string {
  const fills = childElements(blockInner(stylesXml, 'fills'), 'fill');
  return fills[index] ?? '';
}

function pptxShapeByName(slideXml: string, name: string): string {
  const shapes = slideXml.match(/<p:sp\b[^>]*>[\s\S]*?<\/p:sp>/g) ?? [];
  return shapes.find((shape) => shape.includes(`name="${name}"`)) ?? '';
}

describe('office:edit 常用编辑（六批：段落/形状/单元格格式）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-p6-'));
    outDir = join(dir, 'out');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function nativeTool() {
    return createOfficeEditTool({
      isAvailable: async () => false,
      resolveOutputDir: () => outDir,
    });
  }

  it('docx：format_paragraph 扩展字体/行距/段间距并保留既有属性', async () => {
    const source = createNativeDocx(
      '格式扩展',
      '# 标题\n\n第一段正文\n\n第二段正文',
      dir
    ).filePath;
    const tool = nativeTool();
    const firstOut = join(outDir, 'para-format.docx');
    const first = await tool.execute(
      {
        file_path: source,
        op: 'format_paragraph',
        path: '/body/p[2]',
        props: {
          font_name: '微软雅黑',
          line_spacing: 1.5,
          space_before: 6,
          space_after: 12,
          bold: true,
        },
        output_path: firstOut,
      },
      { sessionId: 'sess-p6-para-1' } as never
    );
    expect(first.status).toBe('success');
    const docXml1 = ZipArchive.open(readFileSync(firstOut)).readText(
      'word/document.xml'
    );
    expect(docXml1).toContain('w:ascii="微软雅黑"');
    expect(docXml1).toContain('w:eastAsia="微软雅黑"');
    const spacing1 = /<w:spacing\b[^>]*>/.exec(docXml1)?.[0] ?? '';
    expect(spacing1).toContain('w:line="360"');
    expect(spacing1).toContain('w:lineRule="auto"');
    expect(spacing1).toContain('w:before="120"');
    expect(spacing1).toContain('w:after="240"');
    expect(docXml1).toContain('<w:b/>');
    expect((await extractDocument(firstOut)).text).toContain('第一段正文');

    const secondOut = join(outDir, 'para-format-2.docx');
    const second = await tool.execute(
      {
        file_path: firstOut,
        op: 'format_paragraph',
        path: '/body/p[2]',
        props: { line_spacing: 2, space_after: 0 },
        output_path: secondOut,
      },
      { sessionId: 'sess-p6-para-2' } as never
    );
    expect(second.status).toBe('success');
    const docXml2 = ZipArchive.open(readFileSync(secondOut)).readText(
      'word/document.xml'
    );
    const spacing2 = /<w:spacing\b[^>]*>/.exec(docXml2)?.[0] ?? '';
    expect(spacing2).toContain('w:line="480"');
    expect(spacing2).toContain('w:before="120"');
    expect(spacing2).toContain('w:after="0"');
    expect(docXml2).toContain('w:ascii="微软雅黑"');

    const badFont = await tool.execute(
      {
        file_path: source,
        op: 'format_paragraph',
        path: '/body/p[2]',
        props: { font_name: '   ' },
        output_path: join(outDir, 'para-bad-font.docx'),
      },
      { sessionId: 'sess-p6-para-bad-font' } as never
    );
    expect(badFont.status).toBe('failure');
    const badSpacing = await tool.execute(
      {
        file_path: source,
        op: 'format_paragraph',
        path: '/body/p[2]',
        props: { line_spacing: 0.2 },
        output_path: join(outDir, 'para-bad-line.docx'),
      },
      { sessionId: 'sess-p6-para-bad-line' } as never
    );
    expect(badSpacing.status).toBe('failure');
    expect(String(badSpacing.errorOutput)).toContain('line_spacing');
    const badBefore = await tool.execute(
      {
        file_path: source,
        op: 'format_paragraph',
        path: '/body/p[2]',
        props: { space_before: 501 },
        output_path: join(outDir, 'para-bad-before.docx'),
      },
      { sessionId: 'sess-p6-para-bad-before' } as never
    );
    expect(badBefore.status).toBe('failure');

    const wrongFormat = await tool.execute(
      {
        file_path: createNativeXlsx('表', '| A |\n|---|\n| 1 |', dir).filePath,
        op: 'format_paragraph',
        props: { bold: true },
        output_path: join(outDir, 'para-bad.xlsx'),
      },
      { sessionId: 'sess-p6-para-format' } as never
    );
    expect(wrongFormat.status).toBe('failure');
    expect(String(wrongFormat.errorOutput)).toContain('仅支持 docx');
  }, 30000);

  it('pptx：format_shape 写入/移除文本格式与段落对齐', async () => {
    const source = createNativePptx(
      '形状格式',
      '# 标题文字\n\n- 正文要点',
      dir
    ).filePath;
    const tool = nativeTool();
    const firstOut = join(outDir, 'shape-format.pptx');
    const first = await tool.execute(
      {
        file_path: source,
        op: 'format_shape',
        path: '/slide[1]/shape[2]',
        props: {
          bold: true,
          italic: true,
          underline: true,
          font_size: 14,
          color: '#FF0000',
          font_name: 'Arial',
          alignment: 'center',
        },
        output_path: firstOut,
      },
      { sessionId: 'sess-p6-shape-1' } as never
    );
    expect(first.status).toBe('success');
    const slideXml1 = ZipArchive.open(readFileSync(firstOut)).readText(
      'ppt/slides/slide1.xml'
    );
    const content1 = pptxShapeByName(slideXml1, 'Content');
    expect(content1).not.toBe('');
    expect(content1).toContain('b="1"');
    expect(content1).toContain('i="1"');
    expect(content1).toContain('u="sng"');
    expect(content1).toContain('sz="1400"');
    expect(content1).toContain('<a:srgbClr val="FF0000"/>');
    expect(content1).toContain('typeface="Arial"');
    expect(content1).toContain('<a:pPr algn="ctr"/>');
    const title1 = pptxShapeByName(slideXml1, 'Title');
    expect(title1).not.toContain('typeface="Arial"');
    expect(title1).toContain('sz="3200"');

    const secondOut = join(outDir, 'shape-format-2.pptx');
    const second = await tool.execute(
      {
        file_path: firstOut,
        op: 'format_shape',
        path: '/slide[1]/shape[2]',
        props: {
          bold: false,
          italic: false,
          underline: false,
          font_size: 20,
          alignment: 'right',
        },
        output_path: secondOut,
      },
      { sessionId: 'sess-p6-shape-2' } as never
    );
    expect(second.status).toBe('success');
    const slideXml2 = ZipArchive.open(readFileSync(secondOut)).readText(
      'ppt/slides/slide1.xml'
    );
    const content2 = pptxShapeByName(slideXml2, 'Content');
    expect(content2).not.toContain(' b="1"');
    expect(content2).not.toContain(' i="1"');
    expect(content2).not.toContain(' u="sng"');
    expect(content2).toContain('sz="2000"');
    expect(content2).toContain('<a:srgbClr val="FF0000"/>');
    expect(content2).toContain('typeface="Arial"');
    expect(content2).toContain('<a:pPr algn="r"/>');

    const outOfRange = await tool.execute(
      {
        file_path: source,
        op: 'format_shape',
        path: '/slide[1]/shape[9]',
        props: { bold: true },
        output_path: join(outDir, 'shape-oob.pptx'),
      },
      { sessionId: 'sess-p6-shape-oob' } as never
    );
    expect(outOfRange.status).toBe('failure');
    expect(String(outOfRange.errorOutput)).toContain('找不到形状');

    const badPath = await tool.execute(
      {
        file_path: source,
        op: 'format_shape',
        path: '/slide[1]',
        props: { bold: true },
        output_path: join(outDir, 'shape-bad-path.pptx'),
      },
      { sessionId: 'sess-p6-shape-path' } as never
    );
    expect(badPath.status).toBe('failure');
    expect(String(badPath.errorOutput)).toContain('/slide[N]/shape[M]');

    const badColor = await tool.execute(
      {
        file_path: source,
        op: 'format_shape',
        path: '/slide[1]/shape[2]',
        props: { color: 'red' },
        output_path: join(outDir, 'shape-bad-color.pptx'),
      },
      { sessionId: 'sess-p6-shape-color' } as never
    );
    expect(badColor.status).toBe('failure');
    expect(String(badColor.errorOutput)).toContain('color');

    const wrongFormat = await tool.execute(
      {
        file_path: createNativeDocx('文档', '# 标题', dir).filePath,
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: { bold: true },
        output_path: join(outDir, 'shape-bad.docx'),
      },
      { sessionId: 'sess-p6-shape-format' } as never
    );
    expect(wrongFormat.status).toBe('failure');
    expect(String(wrongFormat.errorOutput)).toContain('仅支持 pptx');
  }, 30000);

  it('xlsx：format_cells 写入字体/填充/对齐并基于旧样式派生', async () => {
    const source = createNativeXlsx(
      '数据',
      '| 名称 | 数量 |\n|---|---|\n| A | 1 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const firstOut = join(outDir, 'cell-format-1.xlsx');
    const first = await tool.execute(
      {
        file_path: source,
        op: 'format_cells',
        props: {
          range: 'A1:B2',
          bold: true,
          fill_color: '#FFE699',
          horizontal: 'center',
          wrap_text: true,
        },
        output_path: firstOut,
      },
      { sessionId: 'sess-p6-cell-1' } as never
    );
    expect(first.status).toBe('success');
    const zip1 = ZipArchive.open(readFileSync(firstOut));
    const sheetXml1 = zip1.readText('xl/worksheets/sheet1.xml');
    const stylesXml1 = zip1.readText('xl/styles.xml');
    const styleA1 = getCellStyle(sheetXml1, 'A1');
    const styleA2 = getCellStyle(sheetXml1, 'A2');
    expect(styleA1).toBeDefined();
    expect(styleA2).toBeDefined();
    expect(styleA1).toBeGreaterThanOrEqual(2);
    const xf1 = getXf(stylesXml1, styleA1!);
    expect(xf1).toContain('applyAlignment="1"');
    expect(xf1).toContain('horizontal="center"');
    expect(xf1).toContain('wrapText="1"');
    expect(xf1).toContain('applyFill="1"');
    const fillId = Number(attrOf(xf1, 'fillId'));
    expect(fillId).toBeGreaterThanOrEqual(1);
    expect(getFill(stylesXml1, fillId)).toContain('<fgColor rgb="FFFFE699"/>');
    const fontId = Number(attrOf(xf1, 'fontId'));
    const font1 = getFont(stylesXml1, fontId);
    expect(font1).toContain('<b/>');
    expect(xf1).toContain('applyFont="1"');
    // 原表格第二行无样式，也应派生并写入新样式
    expect(getCellOpenTag(sheetXml1, 'B2')).toContain(' s="');
    expect(
      XLSX.read(readFileSync(firstOut), { type: 'buffer' }).Sheets['数据']?.[
        'A1'
      ]?.v
    ).toBe('名称');

    const secondOut = join(outDir, 'cell-format-2.xlsx');
    const second = await tool.execute(
      {
        file_path: firstOut,
        op: 'format_cells',
        props: {
          range: 'B2',
          italic: true,
          number_format: '0.00%',
        },
        output_path: secondOut,
      },
      { sessionId: 'sess-p6-cell-2' } as never
    );
    expect(second.status).toBe('success');
    const zip2 = ZipArchive.open(readFileSync(secondOut));
    const sheetXml2 = zip2.readText('xl/worksheets/sheet1.xml');
    const stylesXml2 = zip2.readText('xl/styles.xml');
    expect(getCellStyle(sheetXml2, 'A1')).toBe(styleA1);
    const styleB2 = getCellStyle(sheetXml2, 'B2');
    expect(styleB2).toBeDefined();
    expect(styleB2).not.toBe(getCellStyle(sheetXml1, 'B2'));
    const xfB2 = getXf(stylesXml2, styleB2!);
    expect(xfB2).toContain('applyNumberFormat="1"');
    expect(xfB2).toContain('horizontal="center"');
    expect(xfB2).toContain('wrapText="1"');
    expect(xfB2).toContain('applyFill="1"');
    const numFmts2 = childElements(blockInner(stylesXml2, 'numFmts'), 'numFmt');
    expect(
      numFmts2.some(
        (entry) =>
          attrOf(entry, 'formatCode') === '0.00%' &&
          attrOf(entry, 'numFmtId') === attrOf(xfB2, 'numFmtId')
      )
    ).toBe(true);
    const fontB2 = getFont(stylesXml2, Number(attrOf(xfB2, 'fontId')));
    expect(fontB2).toContain('<b/>');
    expect(fontB2).toContain('<i/>');
    expect(
      XLSX.read(readFileSync(secondOut), { type: 'buffer' }).Sheets['数据']?.[
        'B2'
      ]?.v
    ).toBe(1);
  }, 30000);

  it('xlsx：format_cells 创建缺失单元格并校验非法参数', async () => {
    const source = createNativeXlsx(
      '数据',
      '| A | B |\n|---|---|\n| 1 | 2 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const out = join(outDir, 'cell-missing.xlsx');
    const result = await tool.execute(
      {
        file_path: source,
        op: 'format_cells',
        props: {
          range: 'D4',
          bold: true,
          fill_color: '#00FF00',
          font_color: '#112233',
        },
        output_path: out,
      },
      { sessionId: 'sess-p6-cell-missing' } as never
    );
    expect(result.status).toBe('success');
    const zip = ZipArchive.open(readFileSync(out));
    const sheetXml = zip.readText('xl/worksheets/sheet1.xml');
    const stylesXml = zip.readText('xl/styles.xml');
    expect(sheetXml).toContain('<row r="4">');
    const cellD4 = getCellOpenTag(sheetXml, 'D4');
    expect(cellD4).toContain(' s="');
    const xf = getXf(stylesXml, Number(attrOf(cellD4, 's')));
    expect(xf).toContain('fillId=');
    const font = getFont(stylesXml, Number(attrOf(xf, 'fontId')));
    expect(font).toContain('<b/>');
    expect(font).toContain('<color rgb="FF112233"/>');
    expect(
      XLSX.read(readFileSync(out), { type: 'buffer' }).Sheets['数据']?.['A1']?.v
    ).toBe('A');

    const badRange = await tool.execute(
      {
        file_path: source,
        op: 'format_cells',
        props: { range: 'not-range', bold: true },
        output_path: join(outDir, 'cell-bad-range.xlsx'),
      },
      { sessionId: 'sess-p6-cell-bad-range' } as never
    );
    expect(badRange.status).toBe('failure');
    const emptySpec = await tool.execute(
      {
        file_path: source,
        op: 'format_cells',
        props: { range: 'A1' },
        output_path: join(outDir, 'cell-empty-spec.xlsx'),
      },
      { sessionId: 'sess-p6-cell-empty' } as never
    );
    expect(emptySpec.status).toBe('failure');
    expect(String(emptySpec.errorOutput)).toContain('至少需要提供');
    const badColor = await tool.execute(
      {
        file_path: source,
        op: 'format_cells',
        props: { range: 'A1', fill_color: 'yellow' },
        output_path: join(outDir, 'cell-bad-color.xlsx'),
      },
      { sessionId: 'sess-p6-cell-color' } as never
    );
    expect(badColor.status).toBe('failure');
    expect(String(badColor.errorOutput)).toContain('fill_color');
    const badBool = await tool.execute(
      {
        file_path: source,
        op: 'format_cells',
        props: { range: 'A1', wrap_text: 'yes' },
        output_path: join(outDir, 'cell-bad-bool.xlsx'),
      },
      { sessionId: 'sess-p6-cell-bool' } as never
    );
    expect(badBool.status).toBe('failure');
    const tooMany = await tool.execute(
      {
        file_path: source,
        op: 'format_cells',
        props: { range: 'A1:XFD10', bold: true },
        output_path: join(outDir, 'cell-too-many.xlsx'),
      },
      { sessionId: 'sess-p6-cell-many' } as never
    );
    expect(tooMany.status).toBe('failure');
    expect(String(tooMany.errorOutput)).toContain('50000');
    const wrongFormat = await tool.execute(
      {
        file_path: createNativeDocx('文档', '# 标题', dir).filePath,
        op: 'format_cells',
        props: { range: 'A1', bold: true },
        output_path: join(outDir, 'cell-bad.docx'),
      },
      { sessionId: 'sess-p6-cell-format' } as never
    );
    expect(wrongFormat.status).toBe('failure');
    expect(String(wrongFormat.errorOutput)).toContain('仅支持 xlsx');
  }, 30000);

  it('native-only：officecli 可用时 format_shape/format_cells 仍走原生不调用 runner', async () => {
    let runnerCalls = 0;
    const tool = createOfficeEditTool({
      isAvailable: async () => true,
      runner: async () => {
        runnerCalls += 1;
        return { ok: false, error: '不应调用 officecli' };
      },
      resolveOutputDir: () => outDir,
    });
    const pptxSource = createNativePptx(
      '演示',
      '# 标题文字\n\n- 正文',
      dir
    ).filePath;
    const shape = await tool.execute(
      {
        file_path: pptxSource,
        op: 'format_shape',
        path: '/slide[1]/shape[2]',
        props: { bold: true },
        output_path: join(outDir, 'native-shape.pptx'),
      },
      { sessionId: 'sess-p6-native-shape' } as never
    );
    expect(shape.status).toBe('success');
    expect((shape.data as { fallback?: string }).fallback).toBe('native-ooxml');

    const xlsxSource = createNativeXlsx(
      '表',
      '| A | B |\n|---|---|\n| 1 | 2 |',
      dir
    ).filePath;
    const cell = await tool.execute(
      {
        file_path: xlsxSource,
        op: 'format_cells',
        props: { range: 'A1', bold: true },
        output_path: join(outDir, 'native-cell.xlsx'),
      },
      { sessionId: 'sess-p6-native-cell' } as never
    );
    expect(cell.status).toBe('success');
    expect((cell.data as { fallback?: string }).fallback).toBe('native-ooxml');
    expect(runnerCalls).toBe(0);
  }, 30000);
});
