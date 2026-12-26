/**
 * Office 常用编辑（二十二批）：段落底纹与分页控制 + 工作表页面设置 + 形状阴影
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

describe('office:edit 常用编辑（二十二批：段落底纹分页/工作表页面设置/形状阴影）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-p22-'));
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

  it('docx format_paragraph 设置并清除段落底纹与分页控制', async () => {
    const source = createNativeDocx(
      '段落版式',
      '# 标题\n正文一\n正文二',
      dir
    ).filePath;
    const tool = nativeTool();
    const styled = join(outDir, 'paragraph-layout.docx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'format_paragraph',
        path: '/body/p[2]',
        props: {
          paragraph_shading: '#FFE699',
          page_break_before: true,
          keep_with_next: true,
          keep_lines_together: true,
        },
        output_path: styled,
      },
      { sessionId: 'sess-p22-para' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(styled, /^word\/document\.xml$/);
    expect(xml).toContain(
      '<w:shd w:val="clear" w:color="auto" w:fill="FFE699"/>'
    );
    expect(xml).toContain('<w:pageBreakBefore/>');
    expect(xml).toContain('<w:keepNext/>');
    expect(xml).toContain('<w:keepLines/>');

    const cleared = join(outDir, 'paragraph-layout-cleared.docx');
    const clearRes = await tool.execute(
      {
        file_path: styled,
        op: 'format_paragraph',
        path: '/body/p[2]',
        props: {
          paragraph_shading: 'none',
          page_break_before: false,
          keep_with_next: false,
          keep_lines_together: false,
        },
        output_path: cleared,
      },
      { sessionId: 'sess-p22-para-clear' } as never
    );
    expect(clearRes.status).toBe('success');
    const clearedXml = zipEntry(cleared, /^word\/document\.xml$/);
    expect(clearedXml).not.toContain('FFE699');
    expect(clearedXml).not.toContain('<w:pageBreakBefore');
    expect(clearedXml).not.toContain('<w:keepNext');
    expect(clearedXml).not.toContain('<w:keepLines');
  });

  it('xlsx set_sheet_page_setup 设置并保留既有页边距', async () => {
    const source = createNativeXlsx(
      '打印表',
      '| A | B |\n|---|---|\n| 1 | 2 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const configured = join(outDir, 'sheet-page-setup.xlsx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'set_sheet_page_setup',
        props: {
          sheet: '打印表',
          orientation: 'landscape',
          paper_size: 'A4',
          margin_top: 2.54,
          margin_bottom: 2,
          margin_left: 1.27,
          margin_right: 2,
        },
        output_path: configured,
      },
      { sessionId: 'sess-p22-page' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(configured, /^xl\/worksheets\/sheet1\.xml$/);
    expect(xml).toMatch(/<pageMargins\b[^>]*left="0\.5"/);
    expect(xml).toMatch(/<pageMargins\b[^>]*right="0\.787"/);
    expect(xml).toMatch(/<pageMargins\b[^>]*top="1"/);
    expect(xml).toMatch(/<pageMargins\b[^>]*bottom="0\.787"/);
    expect(xml).toMatch(/<pageMargins\b[^>]*header="0\.3"/);
    expect(xml).toMatch(/<pageSetup\b[^>]*orientation="landscape"/);
    expect(xml).toMatch(/<pageSetup\b[^>]*paperSize="9"/);
    expect(xml.indexOf('<pageMargins')).toBeLessThan(xml.indexOf('<pageSetup'));

    const updated = join(outDir, 'sheet-page-setup-updated.xlsx');
    const updateRes = await tool.execute(
      {
        file_path: configured,
        op: 'set_sheet_page_setup',
        props: {
          sheet: '打印表',
          orientation: 'portrait',
          paper_size: 'Letter',
        },
        output_path: updated,
      },
      { sessionId: 'sess-p22-page-update' } as never
    );
    expect(updateRes.status).toBe('success');
    const updatedXml = zipEntry(updated, /^xl\/worksheets\/sheet1\.xml$/);
    expect(updatedXml.match(/<pageMargins\b/g)?.length).toBe(1);
    expect(updatedXml.match(/<pageSetup\b/g)?.length).toBe(1);
    expect(updatedXml).toMatch(/<pageMargins\b[^>]*top="1"/);
    expect(updatedXml).toMatch(/<pageSetup\b[^>]*orientation="portrait"/);
    expect(updatedXml).toMatch(/<pageSetup\b[^>]*paperSize="1"/);
  });

  it('pptx format_shape 设置、更新与清除形状阴影', async () => {
    const source = createNativePptx('阴影演示', '# 标题', dir).filePath;
    const tool = nativeTool();
    const shadowed = join(outDir, 'shape-shadow.pptx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: { fill_color: '#00FF00', shadow: true, shadow_color: '#FF0000' },
        output_path: shadowed,
      },
      { sessionId: 'sess-p22-shadow' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(shadowed, /^ppt\/slides\/slide1\.xml$/);
    expect(xml).toContain(
      '<a:outerShdw blurRad="40000" dist="30000" dir="2700000" algn="tl" rotWithShape="0">' +
        '<a:srgbClr val="FF0000"><a:alpha val="40000"/></a:srgbClr></a:outerShdw>'
    );
    expect(xml).toContain(
      '<a:solidFill><a:srgbClr val="00FF00"/></a:solidFill>'
    );

    const cleared = join(outDir, 'shape-shadow-cleared.pptx');
    const clearRes = await tool.execute(
      {
        file_path: shadowed,
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: { shadow: false },
        output_path: cleared,
      },
      { sessionId: 'sess-p22-shadow-clear' } as never
    );
    expect(clearRes.status).toBe('success');
    const clearedXml = zipEntry(cleared, /^ppt\/slides\/slide1\.xml$/);
    expect(clearedXml).not.toContain('<a:effectLst');
    expect(clearedXml).not.toContain('<a:outerShdw');
    expect(clearedXml).toContain(
      '<a:solidFill><a:srgbClr val="00FF00"/></a:solidFill>'
    );

    const colorOnly = join(outDir, 'shape-shadow-color.pptx');
    const colorRes = await tool.execute(
      {
        file_path: source,
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: { shadow_color: '#0000FF' },
        output_path: colorOnly,
      },
      { sessionId: 'sess-p22-shadow-color' } as never
    );
    expect(colorRes.status).toBe('success');
    const colorXml = zipEntry(colorOnly, /^ppt\/slides\/slide1\.xml$/);
    expect(colorXml).toContain('<a:srgbClr val="0000FF">');
  });

  it('新能力非法参数失败；officecli 可用仍原生不调 runner', async () => {
    const docx = createNativeDocx('校验文档', '# 标题\n正文', dir).filePath;
    const xlsx = createNativeXlsx(
      '校验表',
      '| A |\n|---|\n| 1 |',
      dir
    ).filePath;
    const pptx = createNativePptx('校验演示', '# 标题', dir).filePath;
    const tool = nativeTool();

    for (const props of [
      { paragraph_shading: 'red' },
      { page_break_before: 'yes' },
      { keep_with_next: 1 },
      { keep_lines_together: 'true' },
    ]) {
      const res = await tool.execute(
        {
          file_path: docx,
          op: 'format_paragraph',
          path: '/body/p[1]',
          props,
          output_path: join(outDir, `bad-para-${JSON.stringify(props)}.docx`),
        },
        { sessionId: 'sess-p22-bad-para' } as never
      );
      expect(res.status).toBe('failure');
    }
    for (const props of [
      {},
      { orientation: 'up' },
      { paper_size: 'B5' },
      { margin_top: -1 },
      { margin_top: 11 },
      { margin_right: 'x' },
      { sheet: '不存在', orientation: 'landscape' },
    ]) {
      const res = await tool.execute(
        {
          file_path: xlsx,
          op: 'set_sheet_page_setup',
          props,
          output_path: join(outDir, `bad-page-${JSON.stringify(props)}.xlsx`),
        },
        { sessionId: 'sess-p22-bad-page' } as never
      );
      expect(res.status).toBe('failure');
    }
    for (const props of [
      { shadow: 'yes' },
      { shadow_color: 'red' },
      { shadow: false, shadow_color: '#FF0000' },
    ]) {
      const res = await tool.execute(
        {
          file_path: pptx,
          op: 'format_shape',
          path: '/slide[1]/shape[1]',
          props,
          output_path: join(outDir, `bad-shadow-${JSON.stringify(props)}.pptx`),
        },
        { sessionId: 'sess-p22-bad-shadow' } as never
      );
      expect(res.status).toBe('failure');
    }
    const wrongFormat = await tool.execute(
      {
        file_path: docx,
        op: 'set_sheet_page_setup',
        props: { orientation: 'landscape' },
        output_path: join(outDir, 'bad-format.xlsx'),
      },
      { sessionId: 'sess-p22-wrong-format' } as never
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
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: { shadow: true },
        output_path: join(outDir, 'native-shadow.pptx'),
      },
      { sessionId: 'sess-p22-native' } as never
    );
    expect(nativeRes.status).toBe('success');
    expect(runnerCalls).toBe(0);
  });
});
