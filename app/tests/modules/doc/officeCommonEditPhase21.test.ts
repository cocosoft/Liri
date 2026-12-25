/**
 * Office 常用编辑（二十一批）：单元格水平对齐 + 工作表视图 + 幻灯片切换
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOfficeEditTool } from '@openliri/office/doc/edit/OfficeEditTool';
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import {
  createNativeDocx,
  createNativePptx,
  createNativeXlsx,
} from '@openliri/tool-office';

function zipEntry(file: string, pattern: RegExp): string {
  const zip = ZipArchive.open(readFileSync(file));
  const name = zip.names().find((entry) => pattern.test(entry))!;
  return zip.readText(name);
}

describe('office:edit 常用编辑（二十一批：单元格水平对齐/工作表视图/幻灯片切换）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-p21-'));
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

  it('docx format_table_cell 设置并更新单元格水平对齐', async () => {
    const source = createNativeDocx(
      '对齐文档',
      '| A | B |\n|---|---|\n| 1 | 2 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const centered = join(outDir, 'cell-center.docx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'format_table_cell',
        path: '/body/tbl[1]/row[1]/cell[1]',
        props: { horizontal_alignment: 'center' },
        output_path: centered,
      },
      { sessionId: 'sess-p21-align' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(centered, /^word\/document\.xml$/);
    expect(xml).toContain('<w:pPr><w:jc w:val="center"/></w:pPr>');
    expect(xml.match(/<w:jc\b/g)?.length).toBe(1);

    const right = join(outDir, 'cell-right.docx');
    const updateRes = await tool.execute(
      {
        file_path: centered,
        op: 'format_table_cell',
        path: '/body/tbl[1]/row[1]/cell[1]',
        props: { horizontal_alignment: 'right' },
        output_path: right,
      },
      { sessionId: 'sess-p21-align-update' } as never
    );
    expect(updateRes.status).toBe('success');
    const updatedXml = zipEntry(right, /^word\/document\.xml$/);
    expect(updatedXml).not.toContain('<w:jc w:val="center"/>');
    expect(updatedXml).toContain('<w:jc w:val="right"/>');
  });

  it('xlsx set_sheet_view 设置网格线/缩放并保留冻结窗格', async () => {
    const source = createNativeXlsx(
      '视图表',
      '| A | B |\n|---|---|\n| 1 | 2 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const viewed = join(outDir, 'sheet-view.xlsx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'set_sheet_view',
        props: { show_gridlines: false, zoom: 120 },
        output_path: viewed,
      },
      { sessionId: 'sess-p21-view' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(viewed, /^xl\/worksheets\/sheet1\.xml$/);
    expect(xml).toMatch(
      /<sheetView\b[^>]*showGridLines="0"[^>]*zoomScale="120"/
    );
    expect(xml.indexOf('<sheetViews')).toBeLessThan(xml.indexOf('<sheetData'));

    const frozen = join(outDir, 'sheet-view-frozen.xlsx');
    const freezeRes = await tool.execute(
      {
        file_path: viewed,
        op: 'freeze_panes',
        props: { row: 1, column: 1 },
        output_path: frozen,
      },
      { sessionId: 'sess-p21-freeze' } as never
    );
    expect(freezeRes.status).toBe('success');
    const frozenXml = zipEntry(frozen, /^xl\/worksheets\/sheet1\.xml$/);
    expect(frozenXml).toContain('<pane xSplit="1" ySplit="1"');

    const updated = join(outDir, 'sheet-view-updated.xlsx');
    const updateRes = await tool.execute(
      {
        file_path: frozen,
        op: 'set_sheet_view',
        props: { show_gridlines: true, zoom: 150 },
        output_path: updated,
      },
      { sessionId: 'sess-p21-view-update' } as never
    );
    expect(updateRes.status).toBe('success');
    const updatedXml = zipEntry(updated, /^xl\/worksheets\/sheet1\.xml$/);
    expect(updatedXml).toMatch(/<sheetView\b[^>]*showGridLines="1"/);
    expect(updatedXml).toMatch(/<sheetView\b[^>]*zoomScale="150"/);
    expect(updatedXml).not.toContain('zoomScale="120"');
    expect(updatedXml).toContain('<pane xSplit="1" ySplit="1"');
  });

  it('pptx slide_transition 设置、更新与清除切换效果', async () => {
    const source = createNativePptx('切换演示', '# 标题', dir).filePath;
    const tool = nativeTool();
    const faded = join(outDir, 'slide-fade.pptx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'slide_transition',
        props: { index: 1, type: 'fade', speed: 'slow' },
        output_path: faded,
      },
      { sessionId: 'sess-p21-transition' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(faded, /^ppt\/slides\/slide1\.xml$/);
    expect(xml).toContain('<p:transition spd="slow"><p:fade/></p:transition>');

    const wiped = join(outDir, 'slide-wipe.pptx');
    const updateRes = await tool.execute(
      {
        file_path: faded,
        op: 'slide_transition',
        props: { index: 1, type: 'wipe', speed: 'fast' },
        output_path: wiped,
      },
      { sessionId: 'sess-p21-transition-update' } as never
    );
    expect(updateRes.status).toBe('success');
    const updatedXml = zipEntry(wiped, /^ppt\/slides\/slide1\.xml$/);
    expect(updatedXml).toContain(
      '<p:transition spd="fast"><p:wipe/></p:transition>'
    );
    expect(updatedXml).not.toContain('<p:fade/>');
    expect(updatedXml.match(/<p:transition\b/g)?.length).toBe(1);

    const cleared = join(outDir, 'slide-cleared.pptx');
    const clearRes = await tool.execute(
      {
        file_path: wiped,
        op: 'slide_transition',
        props: { index: 1, type: 'none' },
        output_path: cleared,
      },
      { sessionId: 'sess-p21-transition-clear' } as never
    );
    expect(clearRes.status).toBe('success');
    const clearedXml = zipEntry(cleared, /^ppt\/slides\/slide1\.xml$/);
    expect(clearedXml).not.toContain('<p:transition');
  });

  it('新能力非法参数失败；officecli 可用仍原生不调 runner', async () => {
    const docx = createNativeDocx(
      '校验文档',
      '| A |\n|---|\n| 1 |',
      dir
    ).filePath;
    const xlsx = createNativeXlsx(
      '校验表',
      '| A |\n|---|\n| 1 |',
      dir
    ).filePath;
    const pptx = createNativePptx('校验演示', '# 标题', dir).filePath;
    const tool = nativeTool();

    for (const props of [
      { horizontal_alignment: 'justify' },
      { horizontal_alignment: 1 },
    ]) {
      const res = await tool.execute(
        {
          file_path: docx,
          op: 'format_table_cell',
          path: '/body/tbl[1]/row[1]/cell[1]',
          props,
          output_path: join(outDir, `bad-align-${JSON.stringify(props)}.docx`),
        },
        { sessionId: 'sess-p21-bad-align' } as never
      );
      expect(res.status).toBe('failure');
    }
    for (const props of [
      {},
      { show_gridlines: 'no' },
      { zoom: 9 },
      { zoom: 401 },
      { zoom: 120.5 },
      { sheet: '', zoom: 120 },
      { sheet: '不存在', zoom: 120 },
    ]) {
      const res = await tool.execute(
        {
          file_path: xlsx,
          op: 'set_sheet_view',
          props,
          output_path: join(outDir, `bad-view-${JSON.stringify(props)}.xlsx`),
        },
        { sessionId: 'sess-p21-bad-view' } as never
      );
      expect(res.status).toBe('failure');
    }
    for (const props of [
      {},
      { index: 0, type: 'fade' },
      { index: 1, type: 'spin' },
      { index: 1, type: 'fade', speed: 'slowest' },
      { index: 1, type: 'none', speed: 'slow' },
      { index: 9, type: 'fade' },
    ]) {
      const res = await tool.execute(
        {
          file_path: pptx,
          op: 'slide_transition',
          props,
          output_path: join(outDir, `bad-trans-${JSON.stringify(props)}.pptx`),
        },
        { sessionId: 'sess-p21-bad-transition' } as never
      );
      expect(res.status).toBe('failure');
    }
    const wrongFormat = await tool.execute(
      {
        file_path: xlsx,
        op: 'slide_transition',
        props: { index: 1, type: 'fade' },
        output_path: join(outDir, 'bad-format.pptx'),
      },
      { sessionId: 'sess-p21-wrong-format' } as never
    );
    expect(wrongFormat.status).toBe('failure');

    let runnerCalls = 0;
    const cliTool = createOfficeEditTool({
      isAvailable: async () => true,
      resolveOutputDir: () => outDir,
      runner: async () => {
        runnerCalls += 1;
        return { ok: true, stdout: '' };
      },
    });
    const nativeRes = await cliTool.execute(
      {
        file_path: pptx,
        op: 'slide_transition',
        props: { index: 1, type: 'push' },
        output_path: join(outDir, 'native-slide-transition.pptx'),
      },
      { sessionId: 'sess-p21-native' } as never
    );
    expect(nativeRes.status).toBe('success');
    expect(runnerCalls).toBe(0);
  });
});
