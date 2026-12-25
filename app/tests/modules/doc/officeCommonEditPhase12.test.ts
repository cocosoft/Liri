/**
 * Office 常用编辑（十二批）：docx 表格单元格合并/取消合并
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOfficeEditTool } from '@openliri/office/doc/edit/OfficeEditTool';
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { createNativeDocx, createNativeXlsx } from '@openliri/tool-office';

function readDocXml(file: string): string {
  return ZipArchive.open(readFileSync(file)).readText('word/document.xml');
}

function cellCount(xml: string): number {
  return xml.match(/<w:tc\b/g)?.length ?? 0;
}

function makeTable(dir: string, name = '合并表格'): string {
  return createNativeDocx(
    name,
    '| A | B | C |\n|---|---|---|\n| 1 | 2 | 3 |\n| 4 | 5 | 6 |',
    dir
  ).filePath;
}

describe('office:edit 常用编辑（十二批：docx 单元格合并/取消合并）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-p12-'));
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

  it('2×2 合并写入 gridSpan/vMerge，取消合并可从 continue 行还原', async () => {
    const source = makeTable(dir);
    const tool = nativeTool();
    const mergedOut = join(outDir, 'merge-2x2.docx');
    const merged = await tool.execute(
      {
        file_path: source,
        op: 'merge_table_cells',
        path: '/body/tbl[1]/row[2]/cell[1]',
        props: { rows: 2, cols: 2 },
        output_path: mergedOut,
      },
      { sessionId: 'sess-p12-merge2x2' } as never
    );
    expect(merged.status).toBe('success');
    const xml1 = readDocXml(mergedOut);
    expect(xml1.match(/<w:gridSpan\b/g)?.length).toBe(2);
    expect(xml1).toContain('<w:gridSpan w:val="2"/>');
    expect(xml1.match(/w:vMerge\b/g)?.length).toBe(2);
    expect(xml1).toContain('<w:vMerge w:val="restart"/>');
    expect(xml1).toContain('<w:vMerge/>');
    expect(cellCount(xml1)).toBe(7);
    // 首行锚点内容保留，后续行锚点内容清空
    expect(xml1).toContain('restart');

    const unmergedOut = join(outDir, 'unmerge-2x2.docx');
    const unmerged = await tool.execute(
      {
        file_path: mergedOut,
        op: 'unmerge_table_cells',
        path: '/body/tbl[1]/row[3]/cell[1]',
        output_path: unmergedOut,
      },
      { sessionId: 'sess-p12-unmerge2x2' } as never
    );
    expect(unmerged.status).toBe('success');
    const xml2 = readDocXml(unmergedOut);
    expect(xml2).not.toContain('w:gridSpan');
    expect(xml2).not.toContain('w:vMerge');
    expect(cellCount(xml2)).toBe(9);
  }, 30000);

  it('1×2 水平合并与 2×1 垂直合并及取消', async () => {
    const source = makeTable(dir);
    const tool = nativeTool();
    const hMergedOut = join(outDir, 'merge-h.docx');
    const hMerged = await tool.execute(
      {
        file_path: source,
        op: 'merge_table_cells',
        path: '/body/tbl[1]/row[1]/cell[1]',
        props: { cols: 2 },
        output_path: hMergedOut,
      },
      { sessionId: 'sess-p12-merge-h' } as never
    );
    expect(hMerged.status).toBe('success');
    const hXml = readDocXml(hMergedOut);
    expect(hXml).toContain('<w:gridSpan w:val="2"/>');
    expect(hXml).not.toContain('w:vMerge');
    const hUnmergedOut = join(outDir, 'unmerge-h.docx');
    const hUnmerged = await tool.execute(
      {
        file_path: hMergedOut,
        op: 'unmerge_table_cells',
        path: '/body/tbl[1]/row[1]/cell[1]',
        output_path: hUnmergedOut,
      },
      { sessionId: 'sess-p12-unmerge-h' } as never
    );
    expect(hUnmerged.status).toBe('success');
    const hRestored = readDocXml(hUnmergedOut);
    expect(hRestored).not.toContain('w:gridSpan');
    expect(cellCount(hRestored)).toBe(9);

    const vMergedOut = join(outDir, 'merge-v.docx');
    const vMerged = await tool.execute(
      {
        file_path: source,
        op: 'merge_table_cells',
        path: '/body/tbl[1]/row[2]/cell[3]',
        props: { rows: 2 },
        output_path: vMergedOut,
      },
      { sessionId: 'sess-p12-merge-v' } as never
    );
    expect(vMerged.status).toBe('success');
    const vXml = readDocXml(vMergedOut);
    expect(vXml).not.toContain('w:gridSpan');
    expect(vXml.match(/w:vMerge\b/g)?.length).toBe(2);
    expect(vXml).toContain('<w:vMerge w:val="restart"/>');
    expect(vXml).toContain('<w:vMerge/>');
    expect(cellCount(vXml)).toBe(9);

    const vUnmergedOut = join(outDir, 'unmerge-v.docx');
    const vUnmerged = await tool.execute(
      {
        file_path: vMergedOut,
        op: 'unmerge_table_cells',
        path: '/body/tbl[1]/row[3]/cell[3]',
        output_path: vUnmergedOut,
      },
      { sessionId: 'sess-p12-unmerge-v' } as never
    );
    expect(vUnmerged.status).toBe('success');
    const vRestored = readDocXml(vUnmergedOut);
    expect(vRestored).not.toContain('w:vMerge');
    expect(cellCount(vRestored)).toBe(9);
  }, 30000);

  it('与既有合并冲突、越界、未合并单元格取消合并、非 docx 失败', async () => {
    const source = makeTable(dir);
    const tool = nativeTool();
    const mergedOut = join(outDir, 'conflict-base.docx');
    expect(
      (
        await tool.execute(
          {
            file_path: source,
            op: 'merge_table_cells',
            path: '/body/tbl[1]/row[2]/cell[1]',
            props: { rows: 2, cols: 2 },
            output_path: mergedOut,
          },
          { sessionId: 'sess-p12-conflict-base' } as never
        )
      ).status
    ).toBe('success');

    const conflict = await tool.execute(
      {
        file_path: mergedOut,
        op: 'merge_table_cells',
        path: '/body/tbl[1]/row[2]/cell[1]',
        props: { rows: 1, cols: 2 },
        output_path: join(outDir, 'conflict-merge.docx'),
      },
      { sessionId: 'sess-p12-conflict' } as never
    );
    expect(conflict.status).toBe('failure');
    expect(String(conflict.errorOutput)).toContain('已合并单元格');

    const outOfBounds = await tool.execute(
      {
        file_path: source,
        op: 'merge_table_cells',
        path: '/body/tbl[1]/row[3]/cell[3]',
        props: { rows: 2, cols: 1 },
        output_path: join(outDir, 'oob-merge.docx'),
      },
      { sessionId: 'sess-p12-oob' } as never
    );
    expect(outOfBounds.status).toBe('failure');
    expect(String(outOfBounds.errorOutput)).toContain('越界');

    const plainCell = await tool.execute(
      {
        file_path: source,
        op: 'unmerge_table_cells',
        path: '/body/tbl[1]/row[2]/cell[1]',
        output_path: join(outDir, 'unmerge-plain.docx'),
      },
      { sessionId: 'sess-p12-plain' } as never
    );
    expect(plainCell.status).toBe('failure');
    expect(String(plainCell.errorOutput)).toContain('不是合并单元格');

    const wrongFormat = await tool.execute(
      {
        file_path: createNativeXlsx(
          '表',
          '| A | B |\n|---|---|\n| 1 | 2 |',
          dir
        ).filePath,
        op: 'merge_table_cells',
        path: '/body/tbl[1]/row[1]/cell[1]',
        props: { rows: 1, cols: 2 },
        output_path: join(outDir, 'bad.xlsx'),
      },
      { sessionId: 'sess-p12-format' } as never
    );
    expect(wrongFormat.status).toBe('failure');
    expect(String(wrongFormat.errorOutput)).toContain('仅支持 docx');
  }, 30000);

  it('非法 rows/cols/path 明确失败', async () => {
    const source = makeTable(dir);
    const tool = nativeTool();
    for (const props of [
      { rows: 0, cols: 2 },
      { rows: 1, cols: 0 },
      { rows: 1, cols: 1 },
      { rows: 1001, cols: 1 },
    ]) {
      const res = await tool.execute(
        {
          file_path: source,
          op: 'merge_table_cells',
          path: '/body/tbl[1]/row[1]/cell[1]',
          props,
          output_path: join(outDir, `bad-${JSON.stringify(props)}.docx`),
        },
        { sessionId: 'sess-p12-bad-props' } as never
      );
      expect(res.status).toBe('failure');
    }
    const badPath = await tool.execute(
      {
        file_path: source,
        op: 'merge_table_cells',
        path: '/body/p[1]',
        props: { rows: 1, cols: 2 },
        output_path: join(outDir, 'bad-path.docx'),
      },
      { sessionId: 'sess-p12-bad-path' } as never
    );
    expect(badPath.status).toBe('failure');
    expect(String(badPath.errorOutput)).toContain(
      '/body/tbl[N]/row[R]/cell[C]'
    );
    const badUnmergePath = await tool.execute(
      {
        file_path: source,
        op: 'unmerge_table_cells',
        path: '/body/p[1]',
        output_path: join(outDir, 'bad-unmerge-path.docx'),
      },
      { sessionId: 'sess-p12-bad-unmerge-path' } as never
    );
    expect(badUnmergePath.status).toBe('failure');
  }, 30000);

  it('officecli 可用时仍走原生不调用 runner', async () => {
    const source = makeTable(dir);
    let runnerCalls = 0;
    const withCli = createOfficeEditTool({
      isAvailable: async () => true,
      runner: async () => {
        runnerCalls += 1;
        return { ok: false, error: '不应调用 officecli' };
      },
      resolveOutputDir: () => outDir,
    });
    const mergeOut = join(outDir, 'native-merge.docx');
    const merge = await withCli.execute(
      {
        file_path: source,
        op: 'merge_table_cells',
        path: '/body/tbl[1]/row[2]/cell[1]',
        props: { rows: 2, cols: 2 },
        output_path: mergeOut,
      },
      { sessionId: 'sess-p12-native-merge' } as never
    );
    expect(merge.status).toBe('success');
    expect((merge.data as { fallback?: string }).fallback).toBe('native-ooxml');
    const unmerge = await withCli.execute(
      {
        file_path: mergeOut,
        op: 'unmerge_table_cells',
        path: '/body/tbl[1]/row[2]/cell[1]',
        output_path: join(outDir, 'native-unmerge.docx'),
      },
      { sessionId: 'sess-p12-native-unmerge' } as never
    );
    expect(unmerge.status).toBe('success');
    expect((unmerge.data as { fallback?: string }).fallback).toBe(
      'native-ooxml'
    );
    expect(runnerCalls).toBe(0);
  }, 30000);
});
