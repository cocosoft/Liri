/**
 * Office 常用编辑（二十七批）：表格行不跨页 + 工作表页眉页脚 + 形状叠放顺序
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

function shapeIds(slideXml: string): string[] {
  return [...slideXml.matchAll(/<p:sp\b[\s\S]*?<\/p:sp>/g)].map(
    (match) => /<p:cNvPr\b[^>]*\bid="(\d+)"/.exec(match[0])?.[1] ?? ''
  );
}

describe('office:edit 常用编辑（二十七批：行不跨页/页眉页脚/形状叠放顺序）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-p27-'));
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

  it('docx format_table 设置并取消行不跨页断行', async () => {
    const source = createNativeDocx(
      '行不跨页',
      '| A | B |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const noSplit = join(outDir, 'table-cant-split.docx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'format_table',
        path: '/body/tbl[1]',
        props: { cant_split_rows: true },
        output_path: noSplit,
      },
      { sessionId: 'sess-p27-cant-split' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(noSplit, /^word\/document\.xml$/);
    expect(xml.match(/<w:cantSplit\/>/g)?.length).toBeGreaterThanOrEqual(2);

    const allowSplit = join(outDir, 'table-can-split.docx');
    const clearRes = await tool.execute(
      {
        file_path: noSplit,
        op: 'format_table',
        path: '/body/tbl[1]',
        props: { cant_split_rows: false },
        output_path: allowSplit,
      },
      { sessionId: 'sess-p27-can-split' } as never
    );
    expect(clearRes.status).toBe('success');
    const clearedXml = zipEntry(allowSplit, /^word\/document\.xml$/);
    expect(clearedXml).not.toContain('<w:cantSplit');
  });

  it('xlsx set_sheet_page_setup 设置、保留与清除页眉页脚', async () => {
    const source = createNativeXlsx(
      '页眉表',
      '| A |\n|---|\n| 1 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const withHF = join(outDir, 'sheet-hf.xlsx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'set_sheet_page_setup',
        props: { header: '&C标题', footer: '第 &P 页' },
        output_path: withHF,
      },
      { sessionId: 'sess-p27-hf' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(withHF, /^xl\/worksheets\/sheet1\.xml$/);
    expect(xml).toContain('<headerFooter><oddHeader>&amp;C标题</oddHeader>');
    expect(xml).toContain('<oddFooter>第 &amp;P 页</oddFooter>');

    const updated = join(outDir, 'sheet-hf-updated.xlsx');
    const updateRes = await tool.execute(
      {
        file_path: withHF,
        op: 'set_sheet_page_setup',
        props: { header: '新页眉' },
        output_path: updated,
      },
      { sessionId: 'sess-p27-hf-update' } as never
    );
    expect(updateRes.status).toBe('success');
    const updatedXml = zipEntry(updated, /^xl\/worksheets\/sheet1\.xml$/);
    expect(updatedXml.match(/<headerFooter\b/g)?.length).toBe(1);
    expect(updatedXml).toContain('<oddHeader>新页眉</oddHeader>');
    expect(updatedXml).toContain('<oddFooter>第 &amp;P 页</oddFooter>');
    expect(updatedXml).not.toContain('&amp;C标题');

    const cleared = join(outDir, 'sheet-hf-cleared.xlsx');
    const clearRes = await tool.execute(
      {
        file_path: updated,
        op: 'set_sheet_page_setup',
        props: { header: '', footer: '' },
        output_path: cleared,
      },
      { sessionId: 'sess-p27-hf-clear' } as never
    );
    expect(clearRes.status).toBe('success');
    const clearedXml = zipEntry(cleared, /^xl\/worksheets\/sheet1\.xml$/);
    expect(clearedXml).not.toContain('<headerFooter');
  });

  it('pptx shape_order 在形状间调整叠放顺序', async () => {
    const source = createNativePptx('顺序演示', '# 标题', dir).filePath;
    const tool = nativeTool();
    const added = join(outDir, 'shape-added.pptx');
    const addRes = await tool.execute(
      {
        file_path: source,
        op: 'shape_add',
        props: { slide: 1, preset: 'rect' },
        output_path: added,
      },
      { sessionId: 'sess-p27-add' } as never
    );
    expect(addRes.status).toBe('success');
    const initialIds = shapeIds(zipEntry(added, /^ppt\/slides\/slide1\.xml$/));
    expect(initialIds.length).toBeGreaterThanOrEqual(2);

    const front = join(outDir, 'shape-front.pptx');
    const frontRes = await tool.execute(
      {
        file_path: added,
        op: 'shape_order',
        props: { slide: 1, shape: 1, direction: 'front' },
        output_path: front,
      },
      { sessionId: 'sess-p27-front' } as never
    );
    expect(frontRes.status).toBe('success');
    const frontIds = shapeIds(zipEntry(front, /^ppt\/slides\/slide1\.xml$/));
    expect(frontIds).toEqual([...initialIds.slice(1), initialIds[0]]);

    const back = join(outDir, 'shape-back.pptx');
    const backRes = await tool.execute(
      {
        file_path: front,
        op: 'shape_order',
        props: {
          slide: 1,
          shape: initialIds.length,
          direction: 'back',
        },
        output_path: back,
      },
      { sessionId: 'sess-p27-back' } as never
    );
    expect(backRes.status).toBe('success');
    expect(shapeIds(zipEntry(back, /^ppt\/slides\/slide1\.xml$/))).toEqual(
      initialIds
    );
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

    for (const props of [{}, { cant_split_rows: 'yes' }]) {
      const res = await tool.execute(
        {
          file_path: docx,
          op: 'format_table',
          path: '/body/tbl[1]',
          props,
          output_path: join(outDir, `bad-table-${JSON.stringify(props)}.docx`),
        },
        { sessionId: 'sess-p27-bad-table' } as never
      );
      expect(res.status).toBe('failure');
    }
    for (const props of [
      { header: 'x'.repeat(256) },
      { footer: 'y'.repeat(256) },
      { header: 123 },
      { footer: true },
    ]) {
      const res = await tool.execute(
        {
          file_path: xlsx,
          op: 'set_sheet_page_setup',
          props,
          output_path: join(outDir, `bad-hf-${JSON.stringify(props)}.xlsx`),
        },
        { sessionId: 'sess-p27-bad-hf' } as never
      );
      expect(res.status).toBe('failure');
    }
    for (const props of [
      {},
      { slide: 0, shape: 1, direction: 'front' },
      { slide: 1, shape: 0, direction: 'front' },
      { slide: 1, shape: 1, direction: 'up' },
      { slide: 9, shape: 1, direction: 'front' },
      { slide: 1, shape: 99, direction: 'front' },
    ]) {
      const res = await tool.execute(
        {
          file_path: pptx,
          op: 'shape_order',
          props,
          output_path: join(outDir, `bad-order-${JSON.stringify(props)}.pptx`),
        },
        { sessionId: 'sess-p27-bad-order' } as never
      );
      expect(res.status).toBe('failure');
    }
    const wrongFormat = await tool.execute(
      {
        file_path: xlsx,
        op: 'shape_order',
        props: { slide: 1, shape: 1, direction: 'front' },
        output_path: join(outDir, 'bad-format.pptx'),
      },
      { sessionId: 'sess-p27-wrong-format' } as never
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
        op: 'shape_order',
        props: { slide: 1, shape: 1, direction: 'forward' },
        output_path: join(outDir, 'native-shape-order.pptx'),
      },
      { sessionId: 'sess-p27-native' } as never
    );
    expect(nativeRes.status).toBe('success');
    expect(runnerCalls).toBe(0);
  });
});
