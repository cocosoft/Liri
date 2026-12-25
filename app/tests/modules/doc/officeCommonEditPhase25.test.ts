/**
 * Office 常用编辑（二十五批）：表格对齐/首行重复 + 工作表适配缩放 + 复制形状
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

describe('office:edit 常用编辑（二十五批：表格对齐/页面适配/复制形状）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-p25-'));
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

  it('docx format_table 设置表格对齐与首行重复', async () => {
    const source = createNativeDocx(
      '表格属性',
      '| A | B |\n|---|---|\n| 1 | 2 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const formatted = join(outDir, 'table-format.docx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'format_table',
        path: '/body/tbl[1]',
        props: { alignment: 'center', repeat_header: true },
        output_path: formatted,
      },
      { sessionId: 'sess-p25-table' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(formatted, /^word\/document\.xml$/);
    expect(xml).toContain('<w:jc w:val="center"/>');
    expect(xml).toContain('<w:tblHeader/>');
    expect(xml).toContain('<w:tblW');

    const updated = join(outDir, 'table-format-updated.docx');
    const updateRes = await tool.execute(
      {
        file_path: formatted,
        op: 'format_table',
        path: '/body/tbl[1]',
        props: { alignment: 'right', repeat_header: false },
        output_path: updated,
      },
      { sessionId: 'sess-p25-table-update' } as never
    );
    expect(updateRes.status).toBe('success');
    const updatedXml = zipEntry(updated, /^word\/document\.xml$/);
    expect(updatedXml).toContain('<w:jc w:val="right"/>');
    expect(updatedXml).not.toContain('<w:jc w:val="center"/>');
    expect(updatedXml).not.toContain('<w:tblHeader');
  });

  it('xlsx set_sheet_page_setup 设置适配宽高并保留既有设置', async () => {
    const source = createNativeXlsx(
      '适配表',
      '| A | B |\n|---|---|\n| 1 | 2 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const fitted = join(outDir, 'sheet-fit.xlsx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'set_sheet_page_setup',
        props: { sheet: '适配表', fit_to_width: 1, fit_to_height: 2 },
        output_path: fitted,
      },
      { sessionId: 'sess-p25-fit' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(fitted, /^xl\/worksheets\/sheet1\.xml$/);
    expect(xml).toContain('<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>');
    expect(xml).toMatch(/<pageSetup\b[^>]*fitToWidth="1"/);
    expect(xml).toMatch(/<pageSetup\b[^>]*fitToHeight="2"/);

    const updated = join(outDir, 'sheet-fit-updated.xlsx');
    const updateRes = await tool.execute(
      {
        file_path: fitted,
        op: 'set_sheet_page_setup',
        props: {
          sheet: '适配表',
          orientation: 'landscape',
          fit_to_width: 0,
        },
        output_path: updated,
      },
      { sessionId: 'sess-p25-fit-update' } as never
    );
    expect(updateRes.status).toBe('success');
    const updatedXml = zipEntry(updated, /^xl\/worksheets\/sheet1\.xml$/);
    expect(updatedXml.match(/<sheetPr\b/g)?.length).toBe(1);
    expect(updatedXml.match(/<pageSetUpPr\b/g)?.length).toBe(1);
    expect(updatedXml).toMatch(/<pageSetup\b[^>]*orientation="landscape"/);
    expect(updatedXml).toMatch(/<pageSetup\b[^>]*fitToWidth="0"/);
    expect(updatedXml).toMatch(/<pageSetup\b[^>]*fitToHeight="2"/);
  });

  it('pptx shape_duplicate 复制形状并分配新 id', async () => {
    const source = createNativePptx('复制演示', '# 标题', dir).filePath;
    const tool = nativeTool();
    const styled = join(outDir, 'shape-styled.pptx');
    const styleRes = await tool.execute(
      {
        file_path: source,
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: { fill_color: '#FF0000' },
        output_path: styled,
      },
      { sessionId: 'sess-p25-style' } as never
    );
    expect(styleRes.status).toBe('success');
    const styledXml = zipEntry(styled, /^ppt\/slides\/slide1\.xml$/);
    const shapesBefore = styledXml.match(/<p:sp\b/g)?.length ?? 0;
    let maxId = 0;
    for (const match of styledXml.matchAll(/\bid="(\d+)"/g)) {
      maxId = Math.max(maxId, Number(match[1]));
    }

    const duplicated = join(outDir, 'shape-duplicated.pptx');
    const res = await tool.execute(
      {
        file_path: styled,
        op: 'shape_duplicate',
        props: { slide: 1, shape: 1 },
        output_path: duplicated,
      },
      { sessionId: 'sess-p25-duplicate' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(duplicated, /^ppt\/slides\/slide1\.xml$/);
    expect(xml.match(/<p:sp\b/g)?.length).toBe(shapesBefore + 1);
    expect(xml).toContain(`id="${maxId + 1}"`);
    expect(xml.match(/val="FF0000"/g)?.length).toBe(2);

    const styledClone = join(outDir, 'shape-clone-shadow.pptx');
    const cloneRes = await tool.execute(
      {
        file_path: duplicated,
        op: 'format_shape',
        path: '/slide[1]/shape[2]',
        props: { shadow: true },
        output_path: styledClone,
      },
      { sessionId: 'sess-p25-clone-shadow' } as never
    );
    expect(cloneRes.status).toBe('success');
    const cloneXml = zipEntry(styledClone, /^ppt\/slides\/slide1\.xml$/);
    expect(cloneXml).toContain('<a:outerShdw');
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
      {},
      { alignment: 'justify' },
      { repeat_header: 'yes' },
    ]) {
      const res = await tool.execute(
        {
          file_path: docx,
          op: 'format_table',
          path: '/body/tbl[1]',
          props,
          output_path: join(outDir, `bad-table-${JSON.stringify(props)}.docx`),
        },
        { sessionId: 'sess-p25-bad-table' } as never
      );
      expect(res.status).toBe('failure');
    }
    for (const props of [
      { fit_to_width: -1 },
      { fit_to_height: 32768 },
      { fit_to_width: 1.5 },
      { fit_to_width: 'x' },
    ]) {
      const res = await tool.execute(
        {
          file_path: xlsx,
          op: 'set_sheet_page_setup',
          props,
          output_path: join(outDir, `bad-fit-${JSON.stringify(props)}.xlsx`),
        },
        { sessionId: 'sess-p25-bad-fit' } as never
      );
      expect(res.status).toBe('failure');
    }
    for (const props of [
      {},
      { slide: 0, shape: 1 },
      { slide: 1, shape: 0 },
      { slide: 9, shape: 1 },
      { slide: 1, shape: 99 },
    ]) {
      const res = await tool.execute(
        {
          file_path: pptx,
          op: 'shape_duplicate',
          props,
          output_path: join(outDir, `bad-dup-${JSON.stringify(props)}.pptx`),
        },
        { sessionId: 'sess-p25-bad-dup' } as never
      );
      expect(res.status).toBe('failure');
    }
    const wrongFormat = await tool.execute(
      {
        file_path: xlsx,
        op: 'shape_duplicate',
        props: { slide: 1, shape: 1 },
        output_path: join(outDir, 'bad-format.pptx'),
      },
      { sessionId: 'sess-p25-wrong-format' } as never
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
        op: 'shape_duplicate',
        props: { slide: 1, shape: 1 },
        output_path: join(outDir, 'native-shape-duplicate.pptx'),
      },
      { sessionId: 'sess-p25-native' } as never
    );
    expect(nativeRes.status).toBe('success');
    expect(runnerCalls).toBe(0);
  });
});
