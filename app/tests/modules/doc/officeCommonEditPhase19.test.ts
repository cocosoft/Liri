/**
 * Office 常用编辑（十九批）：表格行高 + 工作表隐藏 + 幻灯片隐藏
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

describe('office:edit 常用编辑（十九批：表格行高/工作表隐藏/幻灯片隐藏）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-p19-'));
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

  it('docx set_table_row_height 设置与更新行高', async () => {
    const source = createNativeDocx(
      '行高文档',
      '| A | B |\n|---|---|\n| 1 | 2 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const first = join(outDir, 'row-height-1.docx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'set_table_row_height',
        path: '/body/tbl[1]/row[1]',
        props: { height: 1, rule: 'exact' },
        output_path: first,
      },
      { sessionId: 'sess-p19-row' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(first, /^word\/document\.xml$/);
    expect(xml).toContain('<w:trHeight w:val="567" w:hRule="exact"/>');

    const second = join(outDir, 'row-height-2.docx');
    const updateRes = await tool.execute(
      {
        file_path: first,
        op: 'set_table_row_height',
        path: '/body/tbl[1]/row[1]',
        props: { height: 0.5 },
        output_path: second,
      },
      { sessionId: 'sess-p19-row-update' } as never
    );
    expect(updateRes.status).toBe('success');
    const updatedXml = zipEntry(second, /^word\/document\.xml$/);
    expect(updatedXml).toContain('<w:trHeight w:val="283" w:hRule="atLeast"/>');
    expect(updatedXml.match(/<w:trHeight\b/g)?.length).toBe(1);
  });

  it('xlsx set_sheet_visibility 隐藏/显示并拒绝隐藏最后可见表', async () => {
    const source = createNativeXlsx('表', '| A |\n|---|\n| 1 |', dir).filePath;
    const tool = nativeTool();
    const withSecond = join(outDir, 'two-sheets.xlsx');
    const addRes = await tool.execute(
      {
        file_path: source,
        op: 'add_sheet',
        props: { name: '第二表' },
        output_path: withSecond,
      },
      { sessionId: 'sess-p19-add-sheet' } as never
    );
    expect(addRes.status).toBe('success');

    const hidden = join(outDir, 'sheet-hidden.xlsx');
    const hideRes = await tool.execute(
      {
        file_path: withSecond,
        op: 'set_sheet_visibility',
        props: { sheet: '表', hidden: true },
        output_path: hidden,
      },
      { sessionId: 'sess-p19-hide' } as never
    );
    expect(hideRes.status).toBe('success');
    const wbXml = zipEntry(hidden, /^xl\/workbook\.xml$/);
    expect(wbXml).toMatch(/<sheet\b[^>]*name="表"[^>]*state="hidden"/);

    const lastVisible = await tool.execute(
      {
        file_path: hidden,
        op: 'set_sheet_visibility',
        props: { sheet: '第二表', hidden: true },
        output_path: join(outDir, 'all-hidden.xlsx'),
      },
      { sessionId: 'sess-p19-hide-last' } as never
    );
    expect(lastVisible.status).toBe('failure');
    expect(String(lastVisible.errorOutput)).toContain('最后一张可见工作表');

    const shown = join(outDir, 'sheet-shown.xlsx');
    const showRes = await tool.execute(
      {
        file_path: hidden,
        op: 'set_sheet_visibility',
        props: { sheet: '表', hidden: false },
        output_path: shown,
      },
      { sessionId: 'sess-p19-show' } as never
    );
    expect(showRes.status).toBe('success');
    const shownXml = zipEntry(shown, /^xl\/workbook\.xml$/);
    expect(shownXml).not.toMatch(/<sheet\b[^>]*name="表"[^>]*state=/);
  });

  it('pptx slide_hidden 隐藏与显示幻灯片', async () => {
    const source = createNativePptx('隐藏演示', '# 标题', dir).filePath;
    const tool = nativeTool();
    const hidden = join(outDir, 'slide-hidden.pptx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'slide_hidden',
        props: { index: 1, hidden: true },
        output_path: hidden,
      },
      { sessionId: 'sess-p19-slide-hide' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(hidden, /^ppt\/slides\/slide1\.xml$/);
    expect(xml).toMatch(/<p:sld\b[^>]*show="0"/);

    const shown = join(outDir, 'slide-shown.pptx');
    const showRes = await tool.execute(
      {
        file_path: hidden,
        op: 'slide_hidden',
        props: { index: 1, hidden: false },
        output_path: shown,
      },
      { sessionId: 'sess-p19-slide-show' } as never
    );
    expect(showRes.status).toBe('success');
    const shownXml = zipEntry(shown, /^ppt\/slides\/slide1\.xml$/);
    expect(shownXml).not.toMatch(/<p:sld\b[^>]*show=/);
  });

  it('新操作非法参数失败；officecli 可用仍原生不调 runner', async () => {
    const docx = createNativeDocx(
      '校验文档',
      '| A |\n|---|\n| 1 |',
      dir
    ).filePath;
    const xlsx = createNativeXlsx('表', '| A |\n|---|\n| 1 |', dir).filePath;
    const pptx = createNativePptx('校验演示', '# 标题', dir).filePath;
    const tool = nativeTool();

    for (const props of [{}, { height: 0 }, { height: 1, rule: 'auto' }]) {
      const res = await tool.execute(
        {
          file_path: docx,
          op: 'set_table_row_height',
          path: '/body/tbl[1]/row[1]',
          props,
          output_path: join(outDir, `bad-row-${JSON.stringify(props)}.docx`),
        },
        { sessionId: 'sess-p19-bad-row' } as never
      );
      expect(res.status).toBe('failure');
    }
    for (const props of [
      {},
      { hidden: 'yes' },
      { hidden: true, sheet: '不存在' },
    ]) {
      const res = await tool.execute(
        {
          file_path: xlsx,
          op: 'set_sheet_visibility',
          props,
          output_path: join(outDir, `bad-vis-${JSON.stringify(props)}.xlsx`),
        },
        { sessionId: 'sess-p19-bad-vis' } as never
      );
      expect(res.status).toBe('failure');
    }
    for (const props of [
      { index: 1 },
      { index: 9, hidden: true },
      { index: 0, hidden: true },
    ]) {
      const res = await tool.execute(
        {
          file_path: pptx,
          op: 'slide_hidden',
          props,
          output_path: join(outDir, `bad-slide-${JSON.stringify(props)}.pptx`),
        },
        { sessionId: 'sess-p19-bad-slide' } as never
      );
      expect(res.status).toBe('failure');
    }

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
        op: 'slide_hidden',
        props: { index: 1, hidden: true },
        output_path: join(outDir, 'native-slide-hidden.pptx'),
      },
      { sessionId: 'sess-p19-native' } as never
    );
    expect(nativeRes.status).toBe('success');
    expect(runnerCalls).toBe(0);
  });
});
