/**
 * Office 常用编辑（五批）：docx 新建表格与页眉页脚 / pptx 演讲者备注 / xlsx 行高与行列隐藏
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

function rowTags(sheetXml: string): string[] {
  return sheetXml.match(/<row\b[^>]*>/g) ?? [];
}

function colTags(sheetXml: string): string[] {
  return sheetXml.match(/<col\b[^>]*\/>/g) ?? [];
}

describe('office:edit 常用编辑（五批：表格/页眉页脚/备注/行高隐藏）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-p5-'));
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

  it('docx：add type=table 新建表格、转义/换行与非法 rows 失败', async () => {
    const source = createNativeDocx(
      '新建表格',
      '# 标题\n\n正文内容',
      dir
    ).filePath;
    const tool = nativeTool();
    const tableOut = join(outDir, 'table-new.docx');
    const result = await tool.execute(
      {
        file_path: source,
        op: 'add',
        parent: '/body',
        type: 'table',
        props: {
          rows: [
            ['姓名', '备注'],
            ['张三', '含 <标签> & "引号"'],
            ['李四', '第一行\n第二行'],
          ],
        },
        output_path: tableOut,
      },
      { sessionId: 'sess-p5-table' } as never
    );
    expect(result.status).toBe('success');
    const docXml = ZipArchive.open(readFileSync(tableOut)).readText(
      'word/document.xml'
    );
    expect(docXml).toContain('<w:tbl>');
    expect(docXml).toContain('<w:tblGrid>');
    expect(docXml.match(/<w:tr>/g)?.length).toBe(3);
    expect(docXml).toContain('&lt;标签&gt;');
    expect(docXml).toContain('&amp;');
    expect(docXml.indexOf('<w:tbl>')).toBeLessThan(docXml.indexOf('<w:sectPr'));
    expect(docXml).toContain('第一行');
    expect(docXml).toContain('第二行');
    const extracted = await extractDocument(tableOut);
    const text = extracted.markdown ?? extracted.text;
    expect(text).toContain('姓名');
    expect(text).toContain('李四');

    const emptyRows = await tool.execute(
      {
        file_path: source,
        op: 'add',
        parent: '/body',
        type: 'table',
        props: { rows: [] },
        output_path: join(outDir, 'table-empty.docx'),
      },
      { sessionId: 'sess-p5-table-empty' } as never
    );
    expect(emptyRows.status).toBe('failure');
    expect(String(emptyRows.errorOutput)).toContain('props.rows');

    const badCell = await tool.execute(
      {
        file_path: source,
        op: 'add',
        parent: '/body',
        type: 'table',
        props: { rows: [[{ nested: true }]] },
        output_path: join(outDir, 'table-bad-cell.docx'),
      },
      { sessionId: 'sess-p5-table-bad-cell' } as never
    );
    expect(badCell.status).toBe('failure');

    const badParent = await tool.execute(
      {
        file_path: source,
        op: 'add',
        parent: '/body/p[1]',
        type: 'table',
        props: { rows: [['x']] },
        output_path: join(outDir, 'table-bad-parent.docx'),
      },
      { sessionId: 'sess-p5-table-bad-parent' } as never
    );
    expect(badParent.status).toBe('failure');
    expect(String(badParent.errorOutput)).toContain('parent=/body');
  }, 30000);

  it('docx：header_footer 创建/更新页眉页脚 part、关系与 Content Types', async () => {
    const source = createNativeDocx('页眉页脚', '# 标题\n\n正文', dir).filePath;
    const tool = nativeTool();
    const firstOut = join(outDir, 'hf-first.docx');
    const first = await tool.execute(
      {
        file_path: source,
        op: 'header_footer',
        props: { header: '页眉标题\n第二行', footer: '第 1 页' },
        output_path: firstOut,
      },
      { sessionId: 'sess-p5-hf-1' } as never
    );
    expect(first.status).toBe('success');
    const zip1 = ZipArchive.open(readFileSync(firstOut));
    const names1 = zip1.names();
    expect(names1).toContain('word/header1.xml');
    expect(names1).toContain('word/footer1.xml');
    const docXml1 = zip1.readText('word/document.xml');
    expect(docXml1).toContain('<w:headerReference w:type="default"');
    expect(docXml1).toContain('<w:footerReference w:type="default"');
    expect(zip1.readText('word/header1.xml')).toContain('页眉标题');
    expect(zip1.readText('word/header1.xml')).toContain('<w:br/>');
    expect(zip1.readText('word/header1.xml')).toContain('第二行');
    expect(zip1.readText('word/footer1.xml')).toContain('第 1 页');
    const rels1 = zip1.readText('word/_rels/document.xml.rels');
    expect(rels1).toContain('relationships/header');
    expect(rels1).toContain('relationships/footer');
    const ct1 = zip1.readText('[Content_Types].xml');
    expect(ct1).toContain('/word/header1.xml');
    expect(ct1).toContain('/word/footer1.xml');

    const secondOut = join(outDir, 'hf-second.docx');
    const second = await tool.execute(
      {
        file_path: firstOut,
        op: 'header_footer',
        props: { header: '更新页眉' },
        output_path: secondOut,
      },
      { sessionId: 'sess-p5-hf-2' } as never
    );
    expect(second.status).toBe('success');
    const zip2 = ZipArchive.open(readFileSync(secondOut));
    const names2 = zip2.names();
    expect(names2).toContain('word/header1.xml');
    expect(names2).not.toContain('word/header2.xml');
    expect(zip2.readText('word/header1.xml')).toContain('更新页眉');
    expect(zip2.readText('word/header1.xml')).not.toContain('页眉标题');
    expect(zip2.readText('word/footer1.xml')).toContain('第 1 页');
    expect(
      segCount(
        zip2.readText('word/_rels/document.xml.rels'),
        'relationships/header'
      )
    ).toBe(1);

    const missing = await tool.execute(
      {
        file_path: source,
        op: 'header_footer',
        props: {},
        output_path: join(outDir, 'hf-missing.docx'),
      },
      { sessionId: 'sess-p5-hf-missing' } as never
    );
    expect(missing.status).toBe('failure');
    expect(String(missing.errorOutput)).toContain('props.header');

    const nonString = await tool.execute(
      {
        file_path: source,
        op: 'header_footer',
        props: { header: 123 },
        output_path: join(outDir, 'hf-nonstring.docx'),
      },
      { sessionId: 'sess-p5-hf-nonstring' } as never
    );
    expect(nonString.status).toBe('failure');

    const wrongFormat = await tool.execute(
      {
        file_path: createNativeXlsx('表', '| A |\n|---|\n| 1 |', dir).filePath,
        op: 'header_footer',
        props: { header: 'x' },
        output_path: join(outDir, 'hf-bad.xlsx'),
      },
      { sessionId: 'sess-p5-hf-format' } as never
    );
    expect(wrongFormat.status).toBe('failure');
    expect(String(wrongFormat.errorOutput)).toContain('仅支持 docx');
  }, 30000);

  it('pptx：slide_notes 创建/更新备注与笔记母版复用', async () => {
    const source = createNativePptx(
      '备注演示',
      '# 第一页\n- 一\n\n---\n\n# 第二页\n- 二',
      dir
    ).filePath;
    const tool = nativeTool();
    const firstOut = join(outDir, 'notes-first.pptx');
    const first = await tool.execute(
      {
        file_path: source,
        op: 'slide_notes',
        props: { index: 2, text: '备注第一行\n备注第二行' },
        output_path: firstOut,
      },
      { sessionId: 'sess-p5-notes-1' } as never
    );
    expect(first.status).toBe('success');
    const zip1 = ZipArchive.open(readFileSync(firstOut));
    const names1 = zip1.names();
    expect(names1).toContain('ppt/notesSlides/notesSlide2.xml');
    expect(names1).toContain('ppt/notesMasters/notesMaster1.xml');
    const notes1 = zip1.readText('ppt/notesSlides/notesSlide2.xml');
    expect(notes1).toContain('备注第一行');
    expect(notes1).toContain('备注第二行');
    expect(notes1.match(/<a:p>/g)?.length).toBeGreaterThanOrEqual(2);
    const notesRels1 = zip1.readText(
      'ppt/notesSlides/_rels/notesSlide2.xml.rels'
    );
    expect(notesRels1).toContain('../slides/slide2.xml');
    expect(notesRels1).toContain('../notesMasters/notesMaster1.xml');
    expect(zip1.readText('ppt/slides/_rels/slide2.xml.rels')).toContain(
      'relationships/notesSlide'
    );
    expect(zip1.readText('ppt/presentation.xml')).toContain(
      '<p:notesMasterIdLst>'
    );
    const ct1 = zip1.readText('[Content_Types].xml');
    expect(ct1).toContain('/ppt/notesSlides/notesSlide2.xml');
    expect(ct1).toContain('/ppt/notesMasters/notesMaster1.xml');
    const extracted1 = await extractDocument(firstOut);
    expect(extracted1.text).toContain('第一页');
    const markdown1 = extracted1.markdown ?? extracted1.text;
    expect(markdown1).toContain('【备注】\n备注第一行');
    expect(markdown1.indexOf('【备注】')).toBeGreaterThan(
      markdown1.indexOf('## 幻灯片 2')
    );

    const secondOut = join(outDir, 'notes-second.pptx');
    const second = await tool.execute(
      {
        file_path: firstOut,
        op: 'slide_notes',
        props: { index: 2, text: '更新备注' },
        output_path: secondOut,
      },
      { sessionId: 'sess-p5-notes-2' } as never
    );
    expect(second.status).toBe('success');
    const zip2 = ZipArchive.open(readFileSync(secondOut));
    expect(
      zip2
        .names()
        .filter((name) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(name))
        .length
    ).toBe(1);
    expect(zip2.readText('ppt/notesSlides/notesSlide2.xml')).toContain(
      '更新备注'
    );
    expect(zip2.readText('ppt/notesSlides/notesSlide2.xml')).not.toContain(
      '备注第一行'
    );
    const presentation2 = zip2.readText('ppt/presentation.xml');
    expect(presentation2.match(/<p:notesMasterIdLst/g)?.length).toBe(1);
    expect(
      segCount(
        zip2.readText('ppt/slides/_rels/slide2.xml.rels'),
        'relationships/notesSlide'
      )
    ).toBe(1);

    const otherSlideOut = join(outDir, 'notes-other-slide.pptx');
    const otherSlide = await tool.execute(
      {
        file_path: secondOut,
        op: 'slide_notes',
        props: { index: 1, text: '第一页备注' },
        output_path: otherSlideOut,
      },
      { sessionId: 'sess-p5-notes-3' } as never
    );
    expect(otherSlide.status).toBe('success');
    const zip3 = ZipArchive.open(readFileSync(otherSlideOut));
    expect(zip3.names()).toContain('ppt/notesSlides/notesSlide1.xml');
    expect(zip3.names()).toContain('ppt/notesSlides/notesSlide2.xml');
    expect(zip3.names()).not.toContain('ppt/notesMasters/notesMaster2.xml');
    expect(
      zip3.readText('ppt/presentation.xml').match(/<p:notesMasterIdLst/g)
        ?.length
    ).toBe(1);

    const outOfRange = await tool.execute(
      {
        file_path: source,
        op: 'slide_notes',
        props: { index: 9, text: 'x' },
        output_path: join(outDir, 'notes-oob.pptx'),
      },
      { sessionId: 'sess-p5-notes-oob' } as never
    );
    expect(outOfRange.status).toBe('failure');
    expect(String(outOfRange.errorOutput)).toContain('越界');

    const badText = await tool.execute(
      {
        file_path: source,
        op: 'slide_notes',
        props: { index: 1, text: 42 },
        output_path: join(outDir, 'notes-bad-text.pptx'),
      },
      { sessionId: 'sess-p5-notes-bad' } as never
    );
    expect(badText.status).toBe('failure');

    const wrongFormat = await tool.execute(
      {
        file_path: createNativeDocx('文档', '# 标题', dir).filePath,
        op: 'slide_notes',
        props: { index: 1, text: 'x' },
        output_path: join(outDir, 'notes-bad.docx'),
      },
      { sessionId: 'sess-p5-notes-format' } as never
    );
    expect(wrongFormat.status).toBe('failure');
    expect(String(wrongFormat.errorOutput)).toContain('仅支持 pptx');
  }, 30000);

  it('xlsx：row_height / hide_rows / hide_columns 与边界校验', async () => {
    const source = createNativeXlsx(
      '数据',
      '| A | B | C |\n|---|---|---|\n| 1 | 2 | 3 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const heightOut = join(outDir, 'row-height.xlsx');
    const height = await tool.execute(
      {
        file_path: source,
        op: 'row_height',
        props: { row: 1, height: 28.5 },
        output_path: heightOut,
      },
      { sessionId: 'sess-p5-height-1' } as never
    );
    expect(height.status).toBe('success');
    const xml1 = ZipArchive.open(readFileSync(heightOut)).readText(
      'xl/worksheets/sheet1.xml'
    );
    const row1 = rowTags(xml1).find((tag) => attrOf(tag, 'r') === '1');
    expect(row1).toBeDefined();
    expect(attrOf(row1!, 'ht')).toBe('28.5');
    expect(attrOf(row1!, 'customHeight')).toBe('1');
    expect(xml1).toContain('<c r="A1"');
    const wb1 = XLSX.read(readFileSync(heightOut), { type: 'buffer' });
    expect(wb1.Sheets['数据']?.['A1']?.v).toBe('A');

    const heightInsertOut = join(outDir, 'row-height-insert.xlsx');
    const heightInsert = await tool.execute(
      {
        file_path: heightOut,
        op: 'row_height',
        props: { row: 5, height: 20 },
        output_path: heightInsertOut,
      },
      { sessionId: 'sess-p5-height-2' } as never
    );
    expect(heightInsert.status).toBe('success');
    const xml2 = ZipArchive.open(readFileSync(heightInsertOut)).readText(
      'xl/worksheets/sheet1.xml'
    );
    const row5 = rowTags(xml2).find((tag) => attrOf(tag, 'r') === '5');
    expect(row5).toBeDefined();
    expect(attrOf(row5!, 'ht')).toBe('20');
    expect(xml2.indexOf('<row r="5"')).toBeGreaterThan(
      xml2.indexOf('<row r="2"')
    );

    const badHeight = await tool.execute(
      {
        file_path: source,
        op: 'row_height',
        props: { row: 1, height: 500 },
        output_path: join(outDir, 'row-height-bad.xlsx'),
      },
      { sessionId: 'sess-p5-height-bad' } as never
    );
    expect(badHeight.status).toBe('failure');
    const badRow = await tool.execute(
      {
        file_path: source,
        op: 'row_height',
        props: { row: 0, height: 20 },
        output_path: join(outDir, 'row-bad.xlsx'),
      },
      { sessionId: 'sess-p5-row-bad' } as never
    );
    expect(badRow.status).toBe('failure');

    const hideRowsOut = join(outDir, 'hide-rows.xlsx');
    const hideRows = await tool.execute(
      {
        file_path: source,
        op: 'hide_rows',
        props: { rows: '2-3,5' },
        output_path: hideRowsOut,
      },
      { sessionId: 'sess-p5-hide-rows' } as never
    );
    expect(hideRows.status).toBe('success');
    const xml3 = ZipArchive.open(readFileSync(hideRowsOut)).readText(
      'xl/worksheets/sheet1.xml'
    );
    const tags3 = rowTags(xml3);
    expect(
      attrOf(tags3.find((t) => attrOf(t, 'r') === '1')!, 'hidden')
    ).toBeUndefined();
    expect(attrOf(tags3.find((t) => attrOf(t, 'r') === '2')!, 'hidden')).toBe(
      '1'
    );
    expect(attrOf(tags3.find((t) => attrOf(t, 'r') === '3')!, 'hidden')).toBe(
      '1'
    );
    expect(attrOf(tags3.find((t) => attrOf(t, 'r') === '5')!, 'hidden')).toBe(
      '1'
    );

    const showRowsOut = join(outDir, 'show-rows.xlsx');
    const showRows = await tool.execute(
      {
        file_path: hideRowsOut,
        op: 'hide_rows',
        props: { rows: [2, 3], hidden: false },
        output_path: showRowsOut,
      },
      { sessionId: 'sess-p5-show-rows' } as never
    );
    expect(showRows.status).toBe('success');
    const xml4 = ZipArchive.open(readFileSync(showRowsOut)).readText(
      'xl/worksheets/sheet1.xml'
    );
    const tags4 = rowTags(xml4);
    expect(
      attrOf(tags4.find((t) => attrOf(t, 'r') === '2')!, 'hidden')
    ).toBeUndefined();
    expect(
      attrOf(tags4.find((t) => attrOf(t, 'r') === '3')!, 'hidden')
    ).toBeUndefined();
    expect(attrOf(tags4.find((t) => attrOf(t, 'r') === '5')!, 'hidden')).toBe(
      '1'
    );

    const badRows = await tool.execute(
      {
        file_path: source,
        op: 'hide_rows',
        props: { rows: '3-2' },
        output_path: join(outDir, 'hide-rows-bad.xlsx'),
      },
      { sessionId: 'sess-p5-hide-rows-bad' } as never
    );
    expect(badRows.status).toBe('failure');

    const widthOut = join(outDir, 'col-width.xlsx');
    const width = await tool.execute(
      {
        file_path: source,
        op: 'column_width',
        props: { column: 'B', width: 20 },
        output_path: widthOut,
      },
      { sessionId: 'sess-p5-width' } as never
    );
    expect(width.status).toBe('success');

    const hideColsOut = join(outDir, 'hide-cols.xlsx');
    const hideCols = await tool.execute(
      {
        file_path: widthOut,
        op: 'hide_columns',
        props: { columns: 'B:C' },
        output_path: hideColsOut,
      },
      { sessionId: 'sess-p5-hide-cols' } as never
    );
    expect(hideCols.status).toBe('success');
    const xml5 = ZipArchive.open(readFileSync(hideColsOut)).readText(
      'xl/worksheets/sheet1.xml'
    );
    const cols5 = colTags(xml5);
    const colB = cols5.find(
      (tag) => attrOf(tag, 'min') === '2' && attrOf(tag, 'max') === '2'
    );
    const colC = cols5.find(
      (tag) => attrOf(tag, 'min') === '3' && attrOf(tag, 'max') === '3'
    );
    expect(colB).toBeDefined();
    expect(attrOf(colB!, 'width')).toBe('20');
    expect(attrOf(colB!, 'hidden')).toBe('1');
    expect(colC).toBeDefined();
    expect(attrOf(colC!, 'hidden')).toBe('1');

    const showColsOut = join(outDir, 'show-cols.xlsx');
    const showCols = await tool.execute(
      {
        file_path: hideColsOut,
        op: 'hide_columns',
        props: { columns: 'B:C', hidden: false },
        output_path: showColsOut,
      },
      { sessionId: 'sess-p5-show-cols' } as never
    );
    expect(showCols.status).toBe('success');
    const xml6 = ZipArchive.open(readFileSync(showColsOut)).readText(
      'xl/worksheets/sheet1.xml'
    );
    const cols6 = colTags(xml6);
    expect(cols6.some((tag) => attrOf(tag, 'hidden') === '1')).toBe(false);
    const colB6 = cols6.find(
      (tag) => attrOf(tag, 'min') === '2' && attrOf(tag, 'max') === '2'
    );
    expect(colB6).toBeDefined();
    expect(attrOf(colB6!, 'width')).toBe('20');

    const badCols = await tool.execute(
      {
        file_path: source,
        op: 'hide_columns',
        props: { columns: 'C:A' },
        output_path: join(outDir, 'hide-cols-bad.xlsx'),
      },
      { sessionId: 'sess-p5-hide-cols-bad' } as never
    );
    expect(badCols.status).toBe('failure');

    const wrongFormat = await tool.execute(
      {
        file_path: createNativeDocx('文档', '# 标题', dir).filePath,
        op: 'row_height',
        props: { row: 1, height: 20 },
        output_path: join(outDir, 'row-height-bad.docx'),
      },
      { sessionId: 'sess-p5-height-format' } as never
    );
    expect(wrongFormat.status).toBe('failure');
    expect(String(wrongFormat.errorOutput)).toContain('仅支持 xlsx');
  }, 30000);

  it('native-only：officecli 可用时 header_footer/slide_notes/row_height 仍走原生不调用 runner', async () => {
    let runnerCalls = 0;
    const tool = createOfficeEditTool({
      isAvailable: async () => true,
      runner: async () => {
        runnerCalls += 1;
        return { ok: false, error: '不应调用 officecli' };
      },
      resolveOutputDir: () => outDir,
    });
    const docxSource = createNativeDocx('文档', '# 标题', dir).filePath;
    const header = await tool.execute(
      {
        file_path: docxSource,
        op: 'header_footer',
        props: { header: '原生页眉' },
        output_path: join(outDir, 'native-hf.docx'),
      },
      { sessionId: 'sess-p5-native-hf' } as never
    );
    expect(header.status).toBe('success');
    expect((header.data as { fallback?: string }).fallback).toBe(
      'native-ooxml'
    );

    const pptxSource = createNativePptx('演示', '# 标题', dir).filePath;
    const notes = await tool.execute(
      {
        file_path: pptxSource,
        op: 'slide_notes',
        props: { index: 1, text: '原生备注' },
        output_path: join(outDir, 'native-notes.pptx'),
      },
      { sessionId: 'sess-p5-native-notes' } as never
    );
    expect(notes.status).toBe('success');
    expect((notes.data as { fallback?: string }).fallback).toBe('native-ooxml');

    const xlsxSource = createNativeXlsx(
      '表',
      '| A | B |\n|---|---|\n| 1 | 2 |',
      dir
    ).filePath;
    const row = await tool.execute(
      {
        file_path: xlsxSource,
        op: 'row_height',
        props: { row: 1, height: 30 },
        output_path: join(outDir, 'native-row.xlsx'),
      },
      { sessionId: 'sess-p5-native-row' } as never
    );
    expect(row.status).toBe('success');
    expect((row.data as { fallback?: string }).fallback).toBe('native-ooxml');
    expect(runnerCalls).toBe(0);
  }, 30000);
});

function segCount(xml: string, fragment: string): number {
  return xml.split(fragment).length - 1;
}
