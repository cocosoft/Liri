/**
 * Office 常用编辑（四批）：docx 表格行增删 / xlsx 合并单元格与自动筛选 / pptx 新增空白幻灯片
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

describe('office:edit 常用编辑（四批：表格行/合并筛选/空白幻灯片）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-p4-'));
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

  it('docx：表格 add row / remove row 与边界校验', async () => {
    const source = createNativeDocx(
      '表格编辑',
      '| 项目 | 值 |\n|---|---|\n| 原项目 | 1 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const addedOut = join(outDir, 'row-added.docx');
    const added = await tool.execute(
      {
        file_path: source,
        op: 'add',
        parent: '/body/tbl[1]',
        type: 'row',
        props: { values: ['新增项目', 2] },
        output_path: addedOut,
      },
      { sessionId: 'sess-tbl-add' } as never
    );
    expect(added.status).toBe('success');
    const addedText = await extractDocument(addedOut);
    expect(addedText.markdown ?? addedText.text).toContain('新增项目');
    expect(addedText.markdown ?? addedText.text).toContain('2');

    const removedOut = join(outDir, 'row-removed.docx');
    const removed = await tool.execute(
      {
        file_path: addedOut,
        op: 'remove',
        path: '/body/tbl[1]/row[2]',
        output_path: removedOut,
      },
      { sessionId: 'sess-tbl-remove' } as never
    );
    expect(removed.status).toBe('success');
    const removedText = await extractDocument(removedOut);
    const text = removedText.markdown ?? removedText.text;
    expect(text).toContain('项目');
    expect(text).toContain('新增项目');
    expect(text).not.toContain('原项目');

    const badType = await tool.execute(
      {
        file_path: source,
        op: 'add',
        parent: '/body/tbl[1]',
        type: 'p',
        props: { values: ['x'] },
        output_path: join(outDir, 'bad-type.docx'),
      },
      { sessionId: 'sess-tbl-bad-type' } as never
    );
    expect(badType.status).toBe('failure');

    const badValues = await tool.execute(
      {
        file_path: source,
        op: 'add',
        parent: '/body/tbl[1]',
        type: 'row',
        props: { values: [] },
        output_path: join(outDir, 'bad-values.docx'),
      },
      { sessionId: 'sess-tbl-bad-values' } as never
    );
    expect(badValues.status).toBe('failure');
    expect(String(badValues.errorOutput)).toContain('props.values');

    const badIndex = await tool.execute(
      {
        file_path: source,
        op: 'remove',
        path: '/body/tbl[1]/row[9]',
        output_path: join(outDir, 'bad-row.docx'),
      },
      { sessionId: 'sess-tbl-bad-row' } as never
    );
    expect(badIndex.status).toBe('failure');
    expect(String(badIndex.errorOutput)).toContain('找不到表格行');

    // 仅剩表头一行时禁止删除最后一行
    const singleRow = join(outDir, 'single-row.docx');
    const removeOne = await tool.execute(
      {
        file_path: source,
        op: 'remove',
        path: '/body/tbl[1]/row[2]',
        output_path: singleRow,
      },
      { sessionId: 'sess-tbl-first-remove' } as never
    );
    expect(removeOne.status).toBe('success');
    const removeLast = await tool.execute(
      {
        file_path: singleRow,
        op: 'remove',
        path: '/body/tbl[1]/row[1]',
        output_path: join(outDir, 'last-row.docx'),
      },
      { sessionId: 'sess-tbl-last-row' } as never
    );
    expect(removeLast.status).toBe('failure');
    expect(String(removeLast.errorOutput)).toContain('最后一行');
  }, 30000);

  it('xlsx：merge_cells / unmerge_cells 幂等、重叠冲突与节点清理', async () => {
    const source = createNativeXlsx(
      '数据',
      '| A | B | C | D |\n|---|---|---|---|\n| 1 | 2 | 3 | 4 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const mergedOut = join(outDir, 'merged.xlsx');
    const merged = await tool.execute(
      {
        file_path: source,
        op: 'merge_cells',
        props: { range: 'A1:B2' },
        output_path: mergedOut,
      },
      { sessionId: 'sess-merge-1' } as never
    );
    expect(merged.status).toBe('success');
    const xml1 = ZipArchive.open(readFileSync(mergedOut)).readText(
      'xl/worksheets/sheet1.xml'
    );
    expect(xml1).toContain(
      '<mergeCells count="1"><mergeCell ref="A1:B2"/></mergeCells>'
    );
    expect(xml1.indexOf('</sheetData>')).toBeLessThan(
      xml1.indexOf('<mergeCells')
    );
    expect(
      XLSX.read(readFileSync(mergedOut), { type: 'buffer' }).SheetNames
    ).toEqual(['数据']);

    const idempotent = await tool.execute(
      {
        file_path: mergedOut,
        op: 'merge_cells',
        props: { range: 'a1:b2' },
        output_path: join(outDir, 'merged-idem.xlsx'),
      },
      { sessionId: 'sess-merge-idem' } as never
    );
    expect(idempotent.status).toBe('success');

    const mergedTwoOut = join(outDir, 'merged-two.xlsx');
    const mergedTwo = await tool.execute(
      {
        file_path: mergedOut,
        op: 'merge_cells',
        props: { range: 'C1:D2' },
        output_path: mergedTwoOut,
      },
      { sessionId: 'sess-merge-2' } as never
    );
    expect(mergedTwo.status).toBe('success');
    const xml2 = ZipArchive.open(readFileSync(mergedTwoOut)).readText(
      'xl/worksheets/sheet1.xml'
    );
    expect(xml2).toContain(
      '<mergeCells count="2"><mergeCell ref="A1:B2"/><mergeCell ref="C1:D2"/></mergeCells>'
    );

    const overlap = await tool.execute(
      {
        file_path: mergedTwoOut,
        op: 'merge_cells',
        props: { range: 'B1:C2' },
        output_path: join(outDir, 'overlap.xlsx'),
      },
      { sessionId: 'sess-merge-overlap' } as never
    );
    expect(overlap.status).toBe('failure');
    expect(String(overlap.errorOutput)).toContain('重叠');

    const singleCell = await tool.execute(
      {
        file_path: source,
        op: 'merge_cells',
        props: { range: 'A1' },
        output_path: join(outDir, 'single-cell.xlsx'),
      },
      { sessionId: 'sess-merge-single' } as never
    );
    expect(singleCell.status).toBe('failure');

    const unmergedOut = join(outDir, 'unmerged.xlsx');
    const unmerged = await tool.execute(
      {
        file_path: mergedTwoOut,
        op: 'unmerge_cells',
        props: { range: 'A1:B2' },
        output_path: unmergedOut,
      },
      { sessionId: 'sess-unmerge-1' } as never
    );
    expect(unmerged.status).toBe('success');
    const xml3 = ZipArchive.open(readFileSync(unmergedOut)).readText(
      'xl/worksheets/sheet1.xml'
    );
    expect(xml3).toContain(
      '<mergeCells count="1"><mergeCell ref="C1:D2"/></mergeCells>'
    );

    const unmergedLastOut = join(outDir, 'unmerged-last.xlsx');
    const unmergedLast = await tool.execute(
      {
        file_path: unmergedOut,
        op: 'unmerge_cells',
        props: { range: 'C1:D2' },
        output_path: unmergedLastOut,
      },
      { sessionId: 'sess-unmerge-last' } as never
    );
    expect(unmergedLast.status).toBe('success');
    const xml4 = ZipArchive.open(readFileSync(unmergedLastOut)).readText(
      'xl/worksheets/sheet1.xml'
    );
    expect(xml4).not.toContain('<mergeCells');

    const missingMerge = await tool.execute(
      {
        file_path: unmergedLastOut,
        op: 'unmerge_cells',
        props: { range: 'A1:B2' },
        output_path: join(outDir, 'missing-merge.xlsx'),
      },
      { sessionId: 'sess-unmerge-missing' } as never
    );
    expect(missingMerge.status).toBe('failure');
    expect(String(missingMerge.errorOutput)).toContain('找不到合并区域');
  }, 30000);

  it('xlsx：auto_filter 设置/替换/清除与非法区域', async () => {
    const source = createNativeXlsx(
      '筛选表',
      '| A | B |\n|---|---|\n| 1 | 2 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const setOut = join(outDir, 'filter-set.xlsx');
    const set = await tool.execute(
      {
        file_path: source,
        op: 'auto_filter',
        props: { range: 'A1:B2' },
        output_path: setOut,
      },
      { sessionId: 'sess-filter-set' } as never
    );
    expect(set.status).toBe('success');
    const xml1 = ZipArchive.open(readFileSync(setOut)).readText(
      'xl/worksheets/sheet1.xml'
    );
    expect(xml1).toContain('<autoFilter ref="A1:B2"/>');
    expect(xml1.indexOf('</sheetData>')).toBeLessThan(
      xml1.indexOf('<autoFilter')
    );

    const replacedOut = join(outDir, 'filter-replaced.xlsx');
    const replaced = await tool.execute(
      {
        file_path: setOut,
        op: 'auto_filter',
        props: { range: 'A1:B10' },
        output_path: replacedOut,
      },
      { sessionId: 'sess-filter-replace' } as never
    );
    expect(replaced.status).toBe('success');
    const xml2 = ZipArchive.open(readFileSync(replacedOut)).readText(
      'xl/worksheets/sheet1.xml'
    );
    expect(xml2).toContain('<autoFilter ref="A1:B10"/>');
    expect(xml2.match(/<autoFilter\b/g)?.length).toBe(1);

    const clearedOut = join(outDir, 'filter-cleared.xlsx');
    const cleared = await tool.execute(
      {
        file_path: replacedOut,
        op: 'auto_filter',
        props: {},
        output_path: clearedOut,
      },
      { sessionId: 'sess-filter-clear' } as never
    );
    expect(cleared.status).toBe('success');
    const xml3 = ZipArchive.open(readFileSync(clearedOut)).readText(
      'xl/worksheets/sheet1.xml'
    );
    expect(xml3).not.toContain('<autoFilter');

    const badRange = await tool.execute(
      {
        file_path: source,
        op: 'auto_filter',
        props: { range: 'not-a-range' },
        output_path: join(outDir, 'bad-filter.xlsx'),
      },
      { sessionId: 'sess-filter-bad' } as never
    );
    expect(badRange.status).toBe('failure');
    expect(String(badRange.errorOutput)).toContain('range 格式非法');

    const wrongFormat = await tool.execute(
      {
        file_path: createNativeDocx('文档', '# 标题', dir).filePath,
        op: 'auto_filter',
        props: { range: 'A1:B2' },
        output_path: join(outDir, 'bad-filter.docx'),
      },
      { sessionId: 'sess-filter-format' } as never
    );
    expect(wrongFormat.status).toBe('failure');
    expect(String(wrongFormat.errorOutput)).toContain('仅支持 xlsx');
  }, 30000);

  it('pptx：slide_add 支持指定位置插入与默认追加空白幻灯片', async () => {
    const source = createNativePptx(
      '演示',
      '# 第一页\n- 一\n\n---\n\n# 第二页\n- 二',
      dir
    ).filePath;
    const tool = nativeTool();
    const insertedOut = join(outDir, 'slide-inserted.pptx');
    const inserted = await tool.execute(
      {
        file_path: source,
        op: 'slide_add',
        props: { after: 1 },
        output_path: insertedOut,
      },
      { sessionId: 'sess-slide-add' } as never
    );
    expect(inserted.status).toBe('success');
    const zip = ZipArchive.open(readFileSync(insertedOut));
    const presentation = zip.readText('ppt/presentation.xml');
    const rids = [
      ...presentation.matchAll(/<p:sldId\b[^>]*r:id="([^"]+)"/g),
    ].map((match) => match[1]);
    expect(rids).toHaveLength(3);
    // 新页插入在原第 1 页之后（新 rId 由 max+1 生成）
    expect(rids[1]).toBe('rId4');
    expect(zip.readText('ppt/slides/slide3.xml')).toContain('<p:sld');
    expect(zip.readText('ppt/slides/_rels/slide3.xml.rels')).toContain(
      'relationships/slideLayout'
    );
    expect(zip.readText('[Content_Types].xml')).toContain(
      'PartName="/ppt/slides/slide3.xml"'
    );
    expect((await extractDocument(insertedOut)).text).toContain('第一页');

    const prependedOut = join(outDir, 'slide-prepended.pptx');
    const prepended = await tool.execute(
      {
        file_path: source,
        op: 'slide_add',
        props: { after: 0 },
        output_path: prependedOut,
      },
      { sessionId: 'sess-slide-prepend' } as never
    );
    expect(prepended.status).toBe('success');
    const prependedRids = [
      ...ZipArchive.open(readFileSync(prependedOut))
        .readText('ppt/presentation.xml')
        .matchAll(/<p:sldId\b[^>]*r:id="([^"]+)"/g),
    ].map((match) => match[1]);
    expect(prependedRids[0]).toBe('rId4');

    const appendedOut = join(outDir, 'slide-appended.pptx');
    const appended = await tool.execute(
      {
        file_path: source,
        op: 'slide_add',
        props: {},
        output_path: appendedOut,
      },
      { sessionId: 'sess-slide-append' } as never
    );
    expect(appended.status).toBe('success');
    const appendedRids = [
      ...ZipArchive.open(readFileSync(appendedOut))
        .readText('ppt/presentation.xml')
        .matchAll(/<p:sldId\b[^>]*r:id="([^"]+)"/g),
    ].map((match) => match[1]);
    expect(appendedRids[appendedRids.length - 1]).toBe('rId4');

    const outOfRange = await tool.execute(
      {
        file_path: source,
        op: 'slide_add',
        props: { after: 9 },
        output_path: join(outDir, 'bad-slide-add.pptx'),
      },
      { sessionId: 'sess-slide-bad' } as never
    );
    expect(outOfRange.status).toBe('failure');
    expect(String(outOfRange.errorOutput)).toContain('after');
  }, 30000);

  it('native-only：officecli 可用时 merge_cells/slide_add 仍走原生不调用 runner', async () => {
    const xlsxSource = createNativeXlsx(
      '表',
      '| A | B |\n|---|---|\n| 1 | 2 |',
      dir
    ).filePath;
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
        file_path: xlsxSource,
        op: 'merge_cells',
        props: { range: 'A1:B2' },
        output_path: join(outDir, 'native-merge.xlsx'),
      },
      { sessionId: 'sess-merge-native' } as never
    );
    expect(result.status).toBe('success');
    expect(runnerCalls).toBe(0);
    expect((result.data as { fallback?: string }).fallback).toBe(
      'native-ooxml'
    );
  }, 30000);
});
