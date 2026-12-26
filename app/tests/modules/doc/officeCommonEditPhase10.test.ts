/**
 * Office 常用编辑（十批）：xlsx 插入/删除列（同步列宽/合并/筛选/冻结）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as XLSX from 'xlsx';
import { createOfficeEditTool } from '@openliri/office/doc/edit/OfficeEditTool';
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { createNativeDocx, createNativeXlsx } from '@openliri/tool-office';

function readSheet(file: string): string {
  return ZipArchive.open(readFileSync(file)).readText(
    'xl/worksheets/sheet1.xml'
  );
}

describe('office:edit 常用编辑（十批：xlsx 列插入/删除）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-p10-'));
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

  it('insert_columns：右移单元格并同步列宽/合并/筛选/冻结', async () => {
    const source = createNativeXlsx(
      '数据',
      '| 名称 | 数量 |\n|---|---|\n| A | 1 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const mergedOut = join(outDir, 'col-prep-merge.xlsx');
    expect(
      (
        await tool.execute(
          {
            file_path: source,
            op: 'merge_cells',
            props: { range: 'B1:B2' },
            output_path: mergedOut,
          },
          { sessionId: 'sess-p10-merge' } as never
        )
      ).status
    ).toBe('success');
    const filteredOut = join(outDir, 'col-prep-filter.xlsx');
    expect(
      (
        await tool.execute(
          {
            file_path: mergedOut,
            op: 'auto_filter',
            props: { range: 'A1:B2' },
            output_path: filteredOut,
          },
          { sessionId: 'sess-p10-filter' } as never
        )
      ).status
    ).toBe('success');
    const widthOut = join(outDir, 'col-prep-width.xlsx');
    expect(
      (
        await tool.execute(
          {
            file_path: filteredOut,
            op: 'column_width',
            props: { column: 'B', width: 20 },
            output_path: widthOut,
          },
          { sessionId: 'sess-p10-width' } as never
        )
      ).status
    ).toBe('success');
    const frozenOut = join(outDir, 'col-prep-freeze.xlsx');
    expect(
      (
        await tool.execute(
          {
            file_path: widthOut,
            op: 'freeze_panes',
            props: { row: 1, column: 1 },
            output_path: frozenOut,
          },
          { sessionId: 'sess-p10-freeze' } as never
        )
      ).status
    ).toBe('success');

    const insertedOut = join(outDir, 'cols-inserted.xlsx');
    const inserted = await tool.execute(
      {
        file_path: frozenOut,
        op: 'insert_columns',
        props: { column: 'B', count: 1 },
        output_path: insertedOut,
      },
      { sessionId: 'sess-p10-insert' } as never
    );
    expect(inserted.status).toBe('success');
    const xml = readSheet(insertedOut);
    expect(xml).toContain('r="A1"');
    expect(xml).toContain('r="C1"');
    expect(xml).toContain('r="A2"');
    expect(xml).toContain('r="C2"');
    expect(xml).not.toContain('r="B1"');
    expect(xml).toContain('<mergeCell ref="C1:C2"/>');
    expect(xml).toContain('<autoFilter ref="A1:C2"/>');
    expect(xml).toContain('min="3"');
    expect(xml).toContain('max="3"');
    expect(xml).toContain('width="20"');
    expect(xml).toContain('topLeftCell="C2"');

    const wb = XLSX.read(readFileSync(insertedOut), { type: 'buffer' });
    const sheet = wb.Sheets['数据']!;
    expect(sheet['A1']?.v).toBe('名称');
    expect(sheet['B1']).toBeUndefined();
    expect(sheet['C1']?.v).toBe('数量');
    expect(sheet['A2']?.v).toBe('A');
    expect(sheet['C2']?.v).toBe(1);
  }, 30000);

  it('delete_columns：左移单元格并删除/收缩列宽、合并、筛选', async () => {
    const source = createNativeXlsx(
      '数据',
      '| A | B | C | D |\n|---|---|---|---|\n| 1 | 2 | 3 | 4 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const mergedOut = join(outDir, 'delcol-prep-merge.xlsx');
    expect(
      (
        await tool.execute(
          {
            file_path: source,
            op: 'merge_cells',
            props: { range: 'B1:C1' },
            output_path: mergedOut,
          },
          { sessionId: 'sess-p10-del-merge' } as never
        )
      ).status
    ).toBe('success');
    const filteredOut = join(outDir, 'delcol-prep-filter.xlsx');
    expect(
      (
        await tool.execute(
          {
            file_path: mergedOut,
            op: 'auto_filter',
            props: { range: 'A1:D2' },
            output_path: filteredOut,
          },
          { sessionId: 'sess-p10-del-filter' } as never
        )
      ).status
    ).toBe('success');
    const widthOut = join(outDir, 'delcol-prep-width.xlsx');
    expect(
      (
        await tool.execute(
          {
            file_path: filteredOut,
            op: 'column_width',
            props: { column: 'C', width: 25 },
            output_path: widthOut,
          },
          { sessionId: 'sess-p10-del-width' } as never
        )
      ).status
    ).toBe('success');

    const deletedOut = join(outDir, 'cols-deleted.xlsx');
    const deleted = await tool.execute(
      {
        file_path: widthOut,
        op: 'delete_columns',
        props: { column: 2, count: 2 },
        output_path: deletedOut,
      },
      { sessionId: 'sess-p10-delete' } as never
    );
    expect(deleted.status).toBe('success');
    const xml = readSheet(deletedOut);
    expect(xml).not.toContain('<mergeCells');
    expect(xml).not.toContain('<cols');
    expect(xml).toContain('<autoFilter ref="A1:B2"/>');
    const wb = XLSX.read(readFileSync(deletedOut), { type: 'buffer' });
    const sheet = wb.Sheets['数据']!;
    expect(sheet['A1']?.v).toBe('A');
    expect(sheet['B1']?.v).toBe('D');
    expect(sheet['A2']?.v).toBe(1);
    expect(sheet['B2']?.v).toBe(4);
  }, 30000);

  it('delete_columns：部分交叉的合并区域收缩并保留其他列宽', async () => {
    const source = createNativeXlsx(
      '数据',
      '| A | B | C | D |\n|---|---|---|---|\n| 1 | 2 | 3 | 4 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const mergedOut = join(outDir, 'shrink-col-merge.xlsx');
    expect(
      (
        await tool.execute(
          {
            file_path: source,
            op: 'merge_cells',
            props: { range: 'A1:D1' },
            output_path: mergedOut,
          },
          { sessionId: 'sess-p10-shrink-merge' } as never
        )
      ).status
    ).toBe('success');
    const deletedOut = join(outDir, 'shrink-col-deleted.xlsx');
    const deleted = await tool.execute(
      {
        file_path: mergedOut,
        op: 'delete_columns',
        props: { column: 'C', count: 1 },
        output_path: deletedOut,
      },
      { sessionId: 'sess-p10-shrink-delete' } as never
    );
    expect(deleted.status).toBe('success');
    const xml = readSheet(deletedOut);
    expect(xml).toContain('<mergeCell ref="A1:C1"/>');
    expect(xml).not.toContain('A1:D1');
    const wb = XLSX.read(readFileSync(deletedOut), { type: 'buffer' });
    const sheet = wb.Sheets['数据']!;
    expect(sheet['C1']?.v).toBe('D');
    expect(sheet['C2']?.v).toBe(4);
    expect(sheet['D1']).toBeUndefined();
  }, 30000);

  it('含公式的工作表拒绝列插入/删除且不落盘', async () => {
    const source = createNativeXlsx(
      '公式表',
      '| A | B |\n|---|---|\n| =SUM(B1:B2) | 1 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const insertOut = join(outDir, 'formula-col-insert.xlsx');
    const inserted = await tool.execute(
      {
        file_path: source,
        op: 'insert_columns',
        props: { column: 'A', count: 1 },
        output_path: insertOut,
      },
      { sessionId: 'sess-p10-formula-insert' } as never
    );
    expect(inserted.status).toBe('failure');
    expect(String(inserted.errorOutput)).toContain('公式');
    expect(() => readFileSync(insertOut)).toThrow();
    const deleted = await tool.execute(
      {
        file_path: source,
        op: 'delete_columns',
        props: { column: 'B', count: 1 },
        output_path: join(outDir, 'formula-col-delete.xlsx'),
      },
      { sessionId: 'sess-p10-formula-delete' } as never
    );
    expect(deleted.status).toBe('failure');
    expect(String(deleted.errorOutput)).toContain('公式');
  }, 30000);

  it('非法参数/非 xlsx 失败，officecli 可用时仍走原生不调用 runner', async () => {
    const source = createNativeXlsx(
      '数据',
      '| A | B |\n|---|---|\n| 1 | 2 |',
      dir
    ).filePath;
    const tool = nativeTool();
    for (const props of [
      { column: 0 },
      { column: 'XFE' },
      { column: 'A', count: 0 },
      { column: 'A', count: 1001 },
      { column: 'XFD', count: 2 },
    ]) {
      const res = await tool.execute(
        {
          file_path: source,
          op: 'insert_columns',
          props,
          output_path: join(outDir, `bad-${JSON.stringify(props)}.xlsx`),
        },
        { sessionId: 'sess-p10-bad' } as never
      );
      expect(res.status).toBe('failure');
    }
    const missingSheet = await tool.execute(
      {
        file_path: source,
        op: 'delete_columns',
        props: { column: 'A', count: 1, sheet: '不存在' },
        output_path: join(outDir, 'missing-sheet.xlsx'),
      },
      { sessionId: 'sess-p10-missing' } as never
    );
    expect(missingSheet.status).toBe('failure');
    expect(String(missingSheet.errorOutput)).toContain('找不到工作表');

    const wrongFormat = await tool.execute(
      {
        file_path: createNativeDocx('文档', '# 标题', dir).filePath,
        op: 'insert_columns',
        props: { column: 'A', count: 1 },
        output_path: join(outDir, 'bad.docx'),
      },
      { sessionId: 'sess-p10-format' } as never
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
        op: 'insert_columns',
        props: { column: 'B', count: 1 },
        output_path: join(outDir, 'native-insert-col.xlsx'),
      },
      { sessionId: 'sess-p10-native' } as never
    );
    expect(nativeResult.status).toBe('success');
    expect((nativeResult.data as { fallback?: string }).fallback).toBe(
      'native-ooxml'
    );
    expect(runnerCalls).toBe(0);
  }, 30000);
});
