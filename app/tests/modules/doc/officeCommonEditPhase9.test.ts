/**
 * Office 常用编辑（九批）：xlsx 插入/删除行（同步合并/筛选/冻结/维度）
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

describe('office:edit 常用编辑（九批：xlsx 行插入/删除）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-p9-'));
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

  it('insert_rows：下移行与单元格并扩展合并/筛选/冻结', async () => {
    const source = createNativeXlsx(
      '数据',
      '| 名称 | 数量 |\n|---|---|\n| A | 1 |\n| B | 2 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const mergedOut = join(outDir, 'prepared.xlsx');
    const merged = await tool.execute(
      {
        file_path: source,
        op: 'merge_cells',
        props: { range: 'A1:B1' },
        output_path: mergedOut,
      },
      { sessionId: 'sess-p9-prep-merge' } as never
    );
    expect(merged.status).toBe('success');
    const filteredOut = join(outDir, 'prepared-filter.xlsx');
    const filtered = await tool.execute(
      {
        file_path: mergedOut,
        op: 'auto_filter',
        props: { range: 'A1:B3' },
        output_path: filteredOut,
      },
      { sessionId: 'sess-p9-prep-filter' } as never
    );
    expect(filtered.status).toBe('success');
    const frozenOut = join(outDir, 'prepared-freeze.xlsx');
    const frozen = await tool.execute(
      {
        file_path: filteredOut,
        op: 'freeze_panes',
        props: { row: 1 },
        output_path: frozenOut,
      },
      { sessionId: 'sess-p9-prep-freeze' } as never
    );
    expect(frozen.status).toBe('success');

    const insertedOut = join(outDir, 'rows-inserted.xlsx');
    const inserted = await tool.execute(
      {
        file_path: frozenOut,
        op: 'insert_rows',
        props: { row: 2, count: 1 },
        output_path: insertedOut,
      },
      { sessionId: 'sess-p9-insert' } as never
    );
    expect(inserted.status).toBe('success');
    const xml = readSheet(insertedOut);
    expect(xml).toContain('<row r="1">');
    expect(xml).toContain('<row r="3">');
    expect(xml).toContain('<row r="4">');
    expect(xml).not.toContain('<row r="2">');
    expect(xml).toContain('r="A3"');
    expect(xml).toContain('r="B4"');
    expect(xml).toContain('<mergeCell ref="A1:B1"/>');
    expect(xml).toContain('<autoFilter ref="A1:B4"/>');
    expect(xml).toContain('topLeftCell="A3"');

    const wb = XLSX.read(readFileSync(insertedOut), { type: 'buffer' });
    const sheet = wb.Sheets['数据']!;
    expect(sheet['A1']?.v).toBe('名称');
    expect(sheet['A2']).toBeUndefined();
    expect(sheet['A3']?.v).toBe('A');
    expect(sheet['B3']?.v).toBe(1);
    expect(sheet['A4']?.v).toBe('B');
    expect(sheet['B4']?.v).toBe(2);
  }, 30000);

  it('delete_rows：删除行上移并清理/收缩合并、筛选', async () => {
    const source = createNativeXlsx(
      '数据',
      '| A | B |\n|---|---|\n| a1 | 1 |\n| a2 | 2 |\n| a3 | 3 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const mergedOut = join(outDir, 'del-prep-merge.xlsx');
    expect(
      (
        await tool.execute(
          {
            file_path: source,
            op: 'merge_cells',
            props: { range: 'A2:B3' },
            output_path: mergedOut,
          },
          { sessionId: 'sess-p9-del-merge' } as never
        )
      ).status
    ).toBe('success');
    const filteredOut = join(outDir, 'del-prep-filter.xlsx');
    expect(
      (
        await tool.execute(
          {
            file_path: mergedOut,
            op: 'auto_filter',
            props: { range: 'A1:B4' },
            output_path: filteredOut,
          },
          { sessionId: 'sess-p9-del-filter' } as never
        )
      ).status
    ).toBe('success');

    const deletedOut = join(outDir, 'rows-deleted.xlsx');
    const deleted = await tool.execute(
      {
        file_path: filteredOut,
        op: 'delete_rows',
        props: { row: 2, count: 2 },
        output_path: deletedOut,
      },
      { sessionId: 'sess-p9-delete' } as never
    );
    expect(deleted.status).toBe('success');
    const xml = readSheet(deletedOut);
    expect(xml).not.toContain('<mergeCells');
    expect(xml).toContain('<autoFilter ref="A1:B2"/>');
    expect(xml).toContain('<row r="2">');
    const wb = XLSX.read(readFileSync(deletedOut), { type: 'buffer' });
    const sheet = wb.Sheets['数据']!;
    expect(sheet['A1']?.v).toBe('A');
    expect(sheet['A2']?.v).toBe('a3');
    expect(sheet['B2']?.v).toBe(3);
  }, 30000);

  it('delete_rows：部分交叉的合并区域收缩，单格合并移除', async () => {
    const source = createNativeXlsx(
      '数据',
      '| A | B |\n|---|---|\n| a1 | 1 |\n| a2 | 2 |\n| a3 | 3 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const mergedOut = join(outDir, 'shrink-merge.xlsx');
    expect(
      (
        await tool.execute(
          {
            file_path: source,
            op: 'merge_cells',
            props: { range: 'A2:B4' },
            output_path: mergedOut,
          },
          { sessionId: 'sess-p9-shrink-merge' } as never
        )
      ).status
    ).toBe('success');
    const deletedOut = join(outDir, 'shrink-deleted.xlsx');
    const deleted = await tool.execute(
      {
        file_path: mergedOut,
        op: 'delete_rows',
        props: { row: 3, count: 1 },
        output_path: deletedOut,
      },
      { sessionId: 'sess-p9-shrink-delete' } as never
    );
    expect(deleted.status).toBe('success');
    const xml = readSheet(deletedOut);
    expect(xml).toContain('<mergeCell ref="A2:B3"/>');
    expect(xml).not.toContain('A2:B4');
    const wb = XLSX.read(readFileSync(deletedOut), { type: 'buffer' });
    expect(wb.Sheets['数据']?.['A3']?.v).toBe('a3');
  }, 30000);

  it('含公式的工作表拒绝行插入/删除且不落盘', async () => {
    const source = createNativeXlsx(
      '公式表',
      '| A | B |\n|---|---|\n| =SUM(B1:B2) | 1 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const insertOut = join(outDir, 'formula-insert.xlsx');
    const inserted = await tool.execute(
      {
        file_path: source,
        op: 'insert_rows',
        props: { row: 1, count: 1 },
        output_path: insertOut,
      },
      { sessionId: 'sess-p9-formula-insert' } as never
    );
    expect(inserted.status).toBe('failure');
    expect(String(inserted.errorOutput)).toContain('公式');
    expect(() => readFileSync(insertOut)).toThrow();
    const deleted = await tool.execute(
      {
        file_path: source,
        op: 'delete_rows',
        props: { row: 2, count: 1 },
        output_path: join(outDir, 'formula-delete.xlsx'),
      },
      { sessionId: 'sess-p9-formula-delete' } as never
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
      { row: 0 },
      { row: 1, count: 0 },
      { row: 1, count: 1001 },
      { row: 1048576, count: 2 },
    ]) {
      const res = await tool.execute(
        {
          file_path: source,
          op: 'insert_rows',
          props,
          output_path: join(outDir, `bad-${JSON.stringify(props)}.xlsx`),
        },
        { sessionId: 'sess-p9-bad' } as never
      );
      expect(res.status).toBe('failure');
    }
    const missingSheet = await tool.execute(
      {
        file_path: source,
        op: 'delete_rows',
        props: { row: 1, count: 1, sheet: '不存在' },
        output_path: join(outDir, 'missing-sheet.xlsx'),
      },
      { sessionId: 'sess-p9-missing' } as never
    );
    expect(missingSheet.status).toBe('failure');
    expect(String(missingSheet.errorOutput)).toContain('找不到工作表');

    const wrongFormat = await tool.execute(
      {
        file_path: createNativeDocx('文档', '# 标题', dir).filePath,
        op: 'insert_rows',
        props: { row: 1, count: 1 },
        output_path: join(outDir, 'bad.docx'),
      },
      { sessionId: 'sess-p9-format' } as never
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
        op: 'insert_rows',
        props: { row: 2, count: 1 },
        output_path: join(outDir, 'native-insert.xlsx'),
      },
      { sessionId: 'sess-p9-native' } as never
    );
    expect(nativeResult.status).toBe('success');
    expect((nativeResult.data as { fallback?: string }).fallback).toBe(
      'native-ooxml'
    );
    expect(runnerCalls).toBe(0);
  }, 30000);
});
