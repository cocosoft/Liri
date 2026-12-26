/**
 * Office 常用编辑（八批）：docx 表格列 / xlsx 公式 / xlsx 单元格边框
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as XLSX from 'xlsx';
import { createOfficeEditTool } from '@openliri/office/doc/edit/OfficeEditTool';
import { extractDocument } from '@openliri/infra/media/doc/documentReadService';
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { createNativeDocx, createNativeXlsx } from '@openliri/tool-office';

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

function getCellStyle(sheetXml: string, ref: string): number {
  const open = getCellOpenTag(sheetXml, ref);
  const raw = attrOf(open, 's');
  return raw === undefined ? 0 : Number(raw);
}

function getXf(stylesXml: string, index: number): string {
  return childElements(blockInner(stylesXml, 'cellXfs'), 'xf')[index] ?? '';
}

function getBorder(stylesXml: string, index: number): string {
  return childElements(blockInner(stylesXml, 'borders'), 'border')[index] ?? '';
}

describe('office:edit 常用编辑（八批：表格列/公式/边框）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-p8-'));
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

  it('docx：表格列 add / remove，同步 tblGrid 并禁止删最后一列', async () => {
    const source = createNativeDocx(
      '表格列',
      '| 姓名 | 分数 |\n|---|---|\n| 张三 | 90 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const addedOut = join(outDir, 'col-added.docx');
    const added = await tool.execute(
      {
        file_path: source,
        op: 'add',
        parent: '/body/tbl[1]',
        type: 'column',
        props: { values: ['班级', '一班'] },
        output_path: addedOut,
      },
      { sessionId: 'sess-p8-col-add' } as never
    );
    expect(added.status).toBe('success');
    const docXml1 = ZipArchive.open(readFileSync(addedOut)).readText(
      'word/document.xml'
    );
    expect(docXml1.match(/<w:gridCol\b/g)?.length).toBe(3);
    expect(docXml1.match(/<w:tc>/g)?.length).toBe(6);
    const text1 = (await extractDocument(addedOut)).markdown ?? '';
    expect(text1).toContain('姓名');
    expect(text1).toContain('班级');
    expect(text1).toContain('张三');
    expect(text1).toContain('一班');

    const removedOut = join(outDir, 'col-removed.docx');
    const removed = await tool.execute(
      {
        file_path: addedOut,
        op: 'remove',
        path: '/body/tbl[1]/col[2]',
        output_path: removedOut,
      },
      { sessionId: 'sess-p8-col-remove' } as never
    );
    expect(removed.status).toBe('success');
    const docXml2 = ZipArchive.open(readFileSync(removedOut)).readText(
      'word/document.xml'
    );
    expect(docXml2.match(/<w:gridCol\b/g)?.length).toBe(2);
    const text2 = (await extractDocument(removedOut)).markdown ?? '';
    expect(text2).toContain('姓名');
    expect(text2).toContain('班级');
    expect(text2).not.toContain('分数');
    expect(text2).not.toContain('90');

    const removedOne = join(outDir, 'col-removed-one.docx');
    const removeOne = await tool.execute(
      {
        file_path: removedOut,
        op: 'remove',
        path: '/body/tbl[1]/col[1]',
        output_path: removedOne,
      },
      { sessionId: 'sess-p8-col-remove-one' } as never
    );
    expect(removeOne.status).toBe('success');

    const removeLast = await tool.execute(
      {
        file_path: removedOne,
        op: 'remove',
        path: '/body/tbl[1]/col[1]',
        output_path: join(outDir, 'col-last.docx'),
      },
      { sessionId: 'sess-p8-col-last' } as never
    );
    expect(removeLast.status).toBe('failure');
    expect(String(removeLast.errorOutput)).toContain('最后一列');

    const badOutOfRange = await tool.execute(
      {
        file_path: source,
        op: 'remove',
        path: '/body/tbl[1]/col[9]',
        output_path: join(outDir, 'col-oob.docx'),
      },
      { sessionId: 'sess-p8-col-oob' } as never
    );
    expect(badOutOfRange.status).toBe('failure');
    const badValues = await tool.execute(
      {
        file_path: source,
        op: 'add',
        parent: '/body/tbl[1]',
        type: 'column',
        props: { values: [{ nested: true }] },
        output_path: join(outDir, 'col-bad-values.docx'),
      },
      { sessionId: 'sess-p8-col-bad-values' } as never
    );
    expect(badValues.status).toBe('failure');
  }, 30000);

  it('xlsx：set_formula 新建/更新单元格并设置 fullCalcOnLoad', async () => {
    const source = createNativeXlsx(
      '数据',
      '| 名称 | 数量 |\n|---|---|\n| A | 1 |\n| B | 2 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const createdOut = join(outDir, 'formula-new.xlsx');
    const created = await tool.execute(
      {
        file_path: source,
        op: 'set_formula',
        path: '/数据/D4',
        props: { formula: '=SUM(B2:B3)' },
        output_path: createdOut,
      },
      { sessionId: 'sess-p8-formula-new' } as never
    );
    expect(created.status).toBe('success');
    const zip1 = ZipArchive.open(readFileSync(createdOut));
    const sheet1 = zip1.readText('xl/worksheets/sheet1.xml');
    expect(sheet1).toContain('<c r="D4" t="str"><f>SUM(B2:B3)</f><v></v></c>');
    expect(sheet1).toContain('<row r="4">');
    const workbook1 = zip1.readText('xl/workbook.xml');
    const calcTag = /<calcPr\b[^>]*>/.exec(workbook1)?.[0] ?? '';
    expect(calcTag).toContain('fullCalcOnLoad="1"');
    const wb1 = XLSX.read(readFileSync(createdOut), { type: 'buffer' });
    expect(wb1.Sheets['数据']?.['D4']?.f).toBe('SUM(B2:B3)');

    const updatedOut = join(outDir, 'formula-update.xlsx');
    const updated = await tool.execute(
      {
        file_path: createdOut,
        op: 'set_formula',
        path: '/数据/A1',
        props: { formula: '1+2' },
        output_path: updatedOut,
      },
      { sessionId: 'sess-p8-formula-update' } as never
    );
    expect(updated.status).toBe('success');
    const sheet2 = ZipArchive.open(readFileSync(updatedOut)).readText(
      'xl/worksheets/sheet1.xml'
    );
    const openA1 = getCellOpenTag(sheet2, 'A1');
    expect(attrOf(openA1, 's')).toBe('1');
    expect(sheet2).toContain('<c r="A1" s="1" t="str"><f>1+2</f><v></v></c>');
    const wb2 = XLSX.read(readFileSync(updatedOut), { type: 'buffer' });
    expect(wb2.Sheets['数据']?.['B2']?.v).toBe(1);
  }, 30000);

  it('xlsx：set_formula 非法参数失败，officecli 可用时仍走原生不调 runner', async () => {
    const source = createNativeXlsx(
      '数据',
      '| A | B |\n|---|---|\n| 1 | 2 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const emptyFormula = await tool.execute(
      {
        file_path: source,
        op: 'set_formula',
        path: '/数据/A1',
        props: { formula: ' = ' },
        output_path: join(outDir, 'formula-empty.xlsx'),
      },
      { sessionId: 'sess-p8-formula-empty' } as never
    );
    expect(emptyFormula.status).toBe('failure');
    expect(String(emptyFormula.errorOutput)).toContain('props.formula');
    const badPath = await tool.execute(
      {
        file_path: source,
        op: 'set_formula',
        path: '/数据/A1:B2',
        props: { formula: '1+1' },
        output_path: join(outDir, 'formula-bad-path.xlsx'),
      },
      { sessionId: 'sess-p8-formula-bad-path' } as never
    );
    expect(badPath.status).toBe('failure');
    const wrongFormat = await tool.execute(
      {
        file_path: createNativeDocx('文档', '# 标题', dir).filePath,
        op: 'set_formula',
        path: '/数据/A1',
        props: { formula: '1+1' },
        output_path: join(outDir, 'formula-bad.docx'),
      },
      { sessionId: 'sess-p8-formula-format' } as never
    );
    expect(wrongFormat.status).toBe('failure');
    expect(String(wrongFormat.errorOutput)).toContain('仅支持 xlsx');

    let runnerCalls = 0;
    const withCli = createOfficeEditTool({
      isAvailable: async () => true,
      runner: async () => {
        runnerCalls += 1;
        return { ok: false, error: '不应调用 officecli' };
      },
      resolveOutputDir: () => outDir,
    });
    const nativeResult = await withCli.execute(
      {
        file_path: source,
        op: 'set_formula',
        path: '/数据/C3',
        props: { formula: '=1+2' },
        output_path: join(outDir, 'formula-native.xlsx'),
      },
      { sessionId: 'sess-p8-formula-native' } as never
    );
    expect(nativeResult.status).toBe('success');
    expect((nativeResult.data as { fallback?: string }).fallback).toBe(
      'native-ooxml'
    );
    expect(runnerCalls).toBe(0);
  }, 30000);

  it('xlsx：format_cells 支持边框设置/清除并保留其他样式', async () => {
    const source = createNativeXlsx(
      '数据',
      '| A | B |\n|---|---|\n| 1 | 2 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const setOut = join(outDir, 'border-set.xlsx');
    const setResult = await tool.execute(
      {
        file_path: source,
        op: 'format_cells',
        props: {
          range: 'A1:B1',
          bold: true,
          fill_color: '#FFFF00',
          number_format: '0.00',
          border_style: 'thin',
          border_color: '#FF0000',
        },
        output_path: setOut,
      },
      { sessionId: 'sess-p8-border-set' } as never
    );
    expect(setResult.status).toBe('success');
    const zip1 = ZipArchive.open(readFileSync(setOut));
    const sheet1 = zip1.readText('xl/worksheets/sheet1.xml');
    const styles1 = zip1.readText('xl/styles.xml');
    const styleA1 = getCellStyle(sheet1, 'A1');
    const xf1 = getXf(styles1, styleA1);
    expect(xf1).toContain('applyBorder="1"');
    const borderId = Number(attrOf(xf1, 'borderId'));
    expect(borderId).toBeGreaterThanOrEqual(1);
    const borderXml = getBorder(styles1, borderId);
    expect(borderXml).toContain('style="thin"');
    expect(borderXml).toContain('<color rgb="FFFF0000"/>');
    expect(xf1).toContain('applyFill="1"');
    expect(xf1).toContain('applyNumberFormat="1"');
    expect(xf1).toContain('applyFont="1"');
    expect(
      XLSX.read(readFileSync(setOut), { type: 'buffer' }).Sheets['数据']?.['A1']
        ?.v
    ).toBe('A');

    const clearOut = join(outDir, 'border-clear.xlsx');
    const clearResult = await tool.execute(
      {
        file_path: setOut,
        op: 'format_cells',
        props: { range: 'A1:B1', border_style: 'none' },
        output_path: clearOut,
      },
      { sessionId: 'sess-p8-border-clear' } as never
    );
    expect(clearResult.status).toBe('success');
    const zip2 = ZipArchive.open(readFileSync(clearOut));
    const styles2 = zip2.readText('xl/styles.xml');
    const sheet2 = zip2.readText('xl/worksheets/sheet1.xml');
    const xfClear = getXf(styles2, getCellStyle(sheet2, 'A1'));
    expect(xfClear).toContain('applyBorder="1"');
    const clearedBorder = getBorder(
      styles2,
      Number(attrOf(xfClear, 'borderId'))
    );
    expect(clearedBorder).toBe(
      '<border><left/><right/><top/><bottom/><diagonal/></border>'
    );
    // 清除边框仍保留首次设置的填充/对齐/字体等样式
    expect(xfClear).toContain('applyFill="1"');
    expect(xfClear).toContain('applyFont="1"');
  }, 30000);

  it('xlsx：format_cells 边框非法参数失败，officecli 可用时仍原生', async () => {
    const source = createNativeXlsx(
      '数据',
      '| A | B |\n|---|---|\n| 1 | 2 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const colorOnly = await tool.execute(
      {
        file_path: source,
        op: 'format_cells',
        props: { range: 'A1', border_color: '#FF0000' },
        output_path: join(outDir, 'border-color-only.xlsx'),
      },
      { sessionId: 'sess-p8-border-color-only' } as never
    );
    expect(colorOnly.status).toBe('failure');
    expect(String(colorOnly.errorOutput)).toContain('border_style');
    const badStyle = await tool.execute(
      {
        file_path: source,
        op: 'format_cells',
        props: { range: 'A1', border_style: 'double' },
        output_path: join(outDir, 'border-bad-style.xlsx'),
      },
      { sessionId: 'sess-p8-border-bad-style' } as never
    );
    expect(badStyle.status).toBe('failure');
    expect(String(badStyle.errorOutput)).toContain('border_style');
    const badColor = await tool.execute(
      {
        file_path: source,
        op: 'format_cells',
        props: {
          range: 'A1',
          border_style: 'thin',
          border_color: 'red',
        },
        output_path: join(outDir, 'border-bad-color.xlsx'),
      },
      { sessionId: 'sess-p8-border-bad-color' } as never
    );
    expect(badColor.status).toBe('failure');
    expect(String(badColor.errorOutput)).toContain('border_color');

    let runnerCalls = 0;
    const withCli = createOfficeEditTool({
      isAvailable: async () => true,
      runner: async () => {
        runnerCalls += 1;
        return { ok: false, error: '不应调用 officecli' };
      },
      resolveOutputDir: () => outDir,
    });
    const nativeResult = await withCli.execute(
      {
        file_path: source,
        op: 'format_cells',
        props: { range: 'A1', border_style: 'medium' },
        output_path: join(outDir, 'border-native.xlsx'),
      },
      { sessionId: 'sess-p8-border-native' } as never
    );
    expect(nativeResult.status).toBe('success');
    expect((nativeResult.data as { fallback?: string }).fallback).toBe(
      'native-ooxml'
    );
    expect(runnerCalls).toBe(0);
  }, 30000);
});
