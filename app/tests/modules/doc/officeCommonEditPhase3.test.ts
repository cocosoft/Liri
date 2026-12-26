/**
 * Office 常用编辑（三批）：docx 段落格式 / xlsx 冻结窗格与列宽 / pptx 复制幻灯片
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as XLSX from 'xlsx';
import { createOfficeEditTool } from '@openliri/office/doc/edit/OfficeEditTool';
import { extractDocument } from '@openliri/infra/media/doc/documentReadService';
import {
  buildZipArchive,
  ZipArchive,
} from '@openliri/infra/media/doc/zipArchive';
import {
  createNativeDocx,
  createNativePptx,
  createNativeXlsx,
} from '@openliri/tool-office';

function rewriteZipEntry(
  buffer: Buffer,
  targetName: string,
  transform: (text: string) => string
): Buffer {
  const zip = ZipArchive.open(buffer);
  return buildZipArchive(
    zip.names().map((name) => ({
      name,
      data:
        name === targetName
          ? Buffer.from(transform(zip.readText(name)), 'utf8')
          : zip.read(name),
    }))
  );
}

function findParagraphXml(documentXml: string, index: number): string {
  const paragraphs = [
    ...documentXml.matchAll(/<w:p\b[^>]*>[\s\S]*?<\/w:p>|<w:p\b[^>]*\/>/g),
  ].map((match) => match[0]);
  return paragraphs[index] ?? '';
}

describe('office:edit 常用编辑（三批：格式/窗格/列宽/复制幻灯片）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-p3-'));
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

  it('format_paragraph：docx 单段格式写入与再次修改（移除粗斜下划线）', async () => {
    const source = createNativeDocx(
      '格式文档',
      '# 标题\n\n正文段落',
      dir
    ).filePath;
    const tool = nativeTool();
    const firstOut = join(outDir, 'format1.docx');
    const first = await tool.execute(
      {
        file_path: source,
        op: 'format_paragraph',
        path: '/body/p[2]',
        props: {
          bold: true,
          italic: true,
          underline: true,
          alignment: 'center',
          color: '#FF0000',
          font_size: 14,
        },
        output_path: firstOut,
      },
      { sessionId: 'sess-format-1' } as never
    );
    expect(first.status).toBe('success');
    const doc1 = ZipArchive.open(readFileSync(firstOut)).readText(
      'word/document.xml'
    );
    const para1 = findParagraphXml(doc1, 0);
    const para2 = findParagraphXml(doc1, 1);
    expect(para1).not.toContain('w:jc w:val="center"');
    expect(para1).not.toContain('w:color w:val="FF0000"');
    expect(para2).toContain('<w:jc w:val="center"/>');
    expect(para2).toContain('<w:b/>');
    expect(para2).toContain('<w:i/>');
    expect(para2).toContain('<w:u w:val="single"/>');
    expect(para2).toContain('<w:color w:val="FF0000"/>');
    expect(para2).toContain('<w:sz w:val="28"/>');
    expect(para2).toContain('<w:szCs w:val="28"/>');

    const secondOut = join(outDir, 'format2.docx');
    const second = await tool.execute(
      {
        file_path: firstOut,
        op: 'format_paragraph',
        path: '/body/p[2]',
        props: {
          bold: false,
          italic: false,
          underline: false,
          color: '#00f',
          font_size: 12,
        },
        output_path: secondOut,
      },
      { sessionId: 'sess-format-2' } as never
    );
    expect(second.status).toBe('success');
    const para3 = findParagraphXml(
      ZipArchive.open(readFileSync(secondOut)).readText('word/document.xml'),
      1
    );
    expect(para3).not.toContain('<w:b/>');
    expect(para3).not.toContain('<w:i/>');
    expect(para3).not.toContain('<w:u ');
    expect(para3).toContain('<w:color w:val="0000FF"/>');
    expect(para3).toContain('<w:sz w:val="24"/>');
    expect(para3).toContain('<w:jc w:val="center"/>');

    const allOut = join(outDir, 'format-all.docx');
    const all = await tool.execute(
      {
        file_path: source,
        op: 'format_paragraph',
        props: { bold: true },
        output_path: allOut,
      },
      { sessionId: 'sess-format-all' } as never
    );
    expect(all.status).toBe('success');
    const docAll = ZipArchive.open(readFileSync(allOut)).readText(
      'word/document.xml'
    );
    expect(findParagraphXml(docAll, 0)).toContain('<w:b/>');
    expect(findParagraphXml(docAll, 1)).toContain('<w:b/>');

    for (const badProps of [
      {},
      { color: 'red' },
      { alignment: 'diagonal' },
      { font_size: 0 },
      { bold: 'yes' },
    ]) {
      const bad = await tool.execute(
        {
          file_path: source,
          op: 'format_paragraph',
          props: badProps,
          output_path: join(outDir, 'bad-format.docx'),
        },
        { sessionId: 'sess-format-bad' } as never
      );
      expect(bad.status).toBe('failure');
    }

    const badPath = await tool.execute(
      {
        file_path: source,
        op: 'format_paragraph',
        path: '/slide[1]',
        props: { bold: true },
        output_path: join(outDir, 'bad-path.docx'),
      },
      { sessionId: 'sess-format-path' } as never
    );
    expect(badPath.status).toBe('failure');
    expect(String(badPath.errorOutput)).toContain('/body/p[N]');

    const wrongFormat = await tool.execute(
      {
        file_path: createNativeXlsx('表', '| A |\n|---|\n| 1 |', dir).filePath,
        op: 'format_paragraph',
        props: { bold: true },
        output_path: join(outDir, 'bad-format.xlsx'),
      },
      { sessionId: 'sess-format-format' } as never
    );
    expect(wrongFormat.status).toBe('failure');
    expect(String(wrongFormat.errorOutput)).toContain('仅支持 docx');
  }, 30000);

  it('freeze_panes：xlsx 冻结行列、覆盖更新与非法参数校验', async () => {
    const source = createNativeXlsx(
      '数据',
      '| A | B | C |\n|---|---|---|\n| 1 | 2 | 3 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const frozenOut = join(outDir, 'frozen.xlsx');
    const frozen = await tool.execute(
      {
        file_path: source,
        op: 'freeze_panes',
        props: { row: 1, column: 2 },
        output_path: frozenOut,
      },
      { sessionId: 'sess-freeze-both' } as never
    );
    expect(frozen.status).toBe('success');
    const xml1 = ZipArchive.open(readFileSync(frozenOut)).readText(
      'xl/worksheets/sheet1.xml'
    );
    expect(xml1).toContain(
      '<pane xSplit="2" ySplit="1" topLeftCell="C2" activePane="bottomRight" state="frozen"/>'
    );
    expect(xml1.indexOf('<sheetViews')).toBeLessThan(
      xml1.indexOf('<sheetData')
    );

    const rowOnlyOut = join(outDir, 'frozen-rows.xlsx');
    const rowOnly = await tool.execute(
      {
        file_path: frozenOut,
        op: 'freeze_panes',
        props: { row: 2 },
        output_path: rowOnlyOut,
      },
      { sessionId: 'sess-freeze-rows' } as never
    );
    expect(rowOnly.status).toBe('success');
    const xml2 = ZipArchive.open(readFileSync(rowOnlyOut)).readText(
      'xl/worksheets/sheet1.xml'
    );
    expect(xml2).toContain(
      '<pane ySplit="2" topLeftCell="A3" activePane="bottomLeft" state="frozen"/>'
    );
    expect(xml2).not.toContain('xSplit');
    expect(xml2.match(/<pane\b/g)?.length).toBe(1);
    expect(
      XLSX.read(readFileSync(rowOnlyOut), { type: 'buffer' }).SheetNames
    ).toEqual(['数据']);

    for (const badProps of [
      {},
      { row: 0, column: 0 },
      { row: -1 },
      { column: 1.5 },
    ]) {
      const bad = await tool.execute(
        {
          file_path: source,
          op: 'freeze_panes',
          props: badProps,
          output_path: join(outDir, 'bad-freeze.xlsx'),
        },
        { sessionId: 'sess-freeze-bad' } as never
      );
      expect(bad.status).toBe('failure');
    }
    const missingSheet = await tool.execute(
      {
        file_path: source,
        op: 'freeze_panes',
        props: { row: 1, sheet: '不存在' },
        output_path: join(outDir, 'missing-sheet.xlsx'),
      },
      { sessionId: 'sess-freeze-missing' } as never
    );
    expect(missingSheet.status).toBe('failure');
    expect(String(missingSheet.errorOutput)).toContain('找不到工作表');
  }, 30000);

  it('column_width：设置列宽、拆分既有列范围并校验非法列/宽度', async () => {
    const base = createNativeXlsx(
      '数据',
      '| A | B | C |\n|---|---|---|\n| 1 | 2 | 3 |',
      dir
    ).filePath;
    // 构造一个已有 A:C 合并列宽范围的模板
    const source = join(dir, 'cols-template.xlsx');
    writeFileSync(
      source,
      rewriteZipEntry(readFileSync(base), 'xl/worksheets/sheet1.xml', (xml) =>
        xml.replace(
          '<sheetData>',
          '<cols><col min="1" max="3" width="9" customWidth="1"/></cols><sheetData>'
        )
      )
    );
    const tool = nativeTool();
    const sizedOut = join(outDir, 'col-b.xlsx');
    const sized = await tool.execute(
      {
        file_path: source,
        op: 'column_width',
        props: { column: 'B', width: 20 },
        output_path: sizedOut,
      },
      { sessionId: 'sess-col-width' } as never
    );
    expect(sized.status).toBe('success');
    const xml = ZipArchive.open(readFileSync(sizedOut)).readText(
      'xl/worksheets/sheet1.xml'
    );
    expect(xml).toContain('<cols>');
    expect(xml).toMatch(
      /<col min="1" max="1" width="9" customWidth="1"\/><col min="2" max="2" width="20" customWidth="1"\/><col min="3" max="3" width="9" customWidth="1"\/>/
    );
    expect(
      XLSX.read(readFileSync(sizedOut), { type: 'buffer' }).SheetNames
    ).toEqual(['数据']);

    const numericColOut = join(outDir, 'col-3.xlsx');
    const numericCol = await tool.execute(
      {
        file_path: base,
        op: 'column_width',
        props: { column: 3, width: 18.5 },
        output_path: numericColOut,
      },
      { sessionId: 'sess-col-num' } as never
    );
    expect(numericCol.status).toBe('success');
    const xmlNum = ZipArchive.open(readFileSync(numericColOut)).readText(
      'xl/worksheets/sheet1.xml'
    );
    expect(xmlNum).toContain(
      '<cols><col min="3" max="3" width="18.5" customWidth="1"/></cols>'
    );

    for (const badProps of [
      { column: 'B', width: 0 },
      { column: 'B', width: 256 },
      { column: 'XFE', width: 10 },
      { column: 0, width: 10 },
      { column: 'B' },
    ]) {
      const bad = await tool.execute(
        {
          file_path: base,
          op: 'column_width',
          props: badProps,
          output_path: join(outDir, 'bad-col.xlsx'),
        },
        { sessionId: 'sess-col-bad' } as never
      );
      expect(bad.status).toBe('failure');
    }
  }, 30000);

  it('slide_duplicate：复制幻灯片并插入源页之后，校验越界与格式', async () => {
    const source = createNativePptx(
      '演示',
      '# 第一页\n- 一\n\n---\n\n# 第二页\n- 二',
      dir
    ).filePath;
    const tool = nativeTool();
    const duplicatedOut = join(outDir, 'duplicated.pptx');
    const duplicated = await tool.execute(
      {
        file_path: source,
        op: 'slide_duplicate',
        props: { index: 1 },
        output_path: duplicatedOut,
      },
      { sessionId: 'sess-slate-dup' } as never
    );
    expect(duplicated.status).toBe('success');
    const zip = ZipArchive.open(readFileSync(duplicatedOut));
    const presentation = zip.readText('ppt/presentation.xml');
    const rids = [
      ...presentation.matchAll(/<p:sldId\b[^>]*r:id="([^"]+)"/g),
    ].map((match) => match[1]);
    expect(rids).toHaveLength(3);
    expect(rids[1]).toBe('rId4');
    expect(zip.readText('ppt/slides/slide3.xml')).toBe(
      zip.readText('ppt/slides/slide1.xml')
    );
    expect(zip.readText('[Content_Types].xml')).toContain(
      'PartName="/ppt/slides/slide3.xml"'
    );
    const extracted = await extractDocument(duplicatedOut);
    expect(
      (extracted.text.match(/第一页/g) ?? []).length
    ).toBeGreaterThanOrEqual(2);
    expect(extracted.text).toContain('第二页');

    const outOfRange = await tool.execute(
      {
        file_path: source,
        op: 'slide_duplicate',
        props: { index: 3 },
        output_path: join(outDir, 'bad-dup.pptx'),
      },
      { sessionId: 'sess-dup-bad' } as never
    );
    expect(outOfRange.status).toBe('failure');
    expect(String(outOfRange.errorOutput)).toContain('越界');

    const wrongFormat = await tool.execute(
      {
        file_path: createNativeDocx('文档', '# 标题', dir).filePath,
        op: 'slide_duplicate',
        props: { index: 1 },
        output_path: join(outDir, 'bad-dup.docx'),
      },
      { sessionId: 'sess-dup-format' } as never
    );
    expect(wrongFormat.status).toBe('failure');
    expect(String(wrongFormat.errorOutput)).toContain('仅支持 pptx');
  }, 30000);

  it('native-only：officecli 可用时 format_paragraph 仍走原生且不调用 runner', async () => {
    const source = createNativeDocx('原生格式', '# 标题\n\n正文', dir).filePath;
    let runnerCalls = 0;
    const tool = createOfficeEditTool({
      isAvailable: async () => true,
      runner: async () => {
        runnerCalls += 1;
        return { ok: false, error: '不应调用 officecli' };
      },
      resolveOutputDir: () => outDir,
    });
    const result = await tool.execute(
      {
        file_path: source,
        op: 'format_paragraph',
        path: '/body/p[2]',
        props: { bold: true },
        output_path: join(outDir, 'native-format.docx'),
      },
      { sessionId: 'sess-format-native' } as never
    );
    expect(result.status).toBe('success');
    expect(runnerCalls).toBe(0);
    expect((result.data as { fallback?: string }).fallback).toBe(
      'native-ooxml'
    );
    const para = findParagraphXml(
      ZipArchive.open(
        readFileSync(join(outDir, 'native-format.docx'))
      ).readText('word/document.xml'),
      1
    );
    expect(para).toContain('<w:b/>');
  }, 30000);
});
