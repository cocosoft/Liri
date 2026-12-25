/**
 * Office 常用编辑（二十三批）：段落边框 + 单元格删除线与旋转 + 形状透明度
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

function xlsxCellFont(
  stylesXml: string,
  sheetXml: string,
  ref: string
): { fontXml: string; xfXml: string } {
  const cellOpen =
    new RegExp(`<c\\b[^>]*r="${ref}"[^>]*>`).exec(sheetXml)?.[0] ?? '';
  const styleIndex = Number(/\bs="(\d+)"/.exec(cellOpen)?.[1] ?? '0');
  const xfsInner =
    /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(stylesXml)?.[1] ?? '';
  const xfs = xfsInner.match(/<xf\b[^>]*\/>|<xf\b[^>]*>[\s\S]*?<\/xf>/g) ?? [];
  const xfXml = xfs[styleIndex] ?? '';
  const fontId = Number(/\bfontId="(\d+)"/.exec(xfXml)?.[1] ?? '0');
  const fontsInner =
    /<fonts\b[^>]*>([\s\S]*?)<\/fonts>/.exec(stylesXml)?.[1] ?? '';
  const fonts =
    fontsInner.match(/<font\b[^>]*\/>|<font\b[^>]*>[\s\S]*?<\/font>/g) ?? [];
  return { fontXml: fonts[fontId] ?? '', xfXml };
}

describe('office:edit 常用编辑（二十三批：段落边框/单元格删除线旋转/形状透明度）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-p23-'));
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

  it('docx format_paragraph 设置并清除段落四边边框', async () => {
    const source = createNativeDocx('段落边框', '正文一\n正文二', dir).filePath;
    const tool = nativeTool();
    const bordered = join(outDir, 'paragraph-border.docx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'format_paragraph',
        path: '/body/p[1]',
        props: {
          paragraph_border_style: 'single',
          paragraph_border_color: '#FF0000',
          paragraph_border_size: 2,
        },
        output_path: bordered,
      },
      { sessionId: 'sess-p23-border' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(bordered, /^word\/document\.xml$/);
    expect(xml).toContain('<w:pBdr>');
    for (const side of ['top', 'left', 'bottom', 'right']) {
      expect(xml).toContain(
        `<w:${side} w:val="single" w:sz="16" w:space="1" w:color="FF0000"/>`
      );
    }

    const cleared = join(outDir, 'paragraph-border-cleared.docx');
    const clearRes = await tool.execute(
      {
        file_path: bordered,
        op: 'format_paragraph',
        path: '/body/p[1]',
        props: { paragraph_border_style: 'none' },
        output_path: cleared,
      },
      { sessionId: 'sess-p23-border-clear' } as never
    );
    expect(clearRes.status).toBe('success');
    const clearedXml = zipEntry(cleared, /^word\/document\.xml$/);
    expect(clearedXml).toContain('<w:pBdr>');
    expect(clearedXml).toContain('<w:top w:val="nil"/>');
    expect(clearedXml).not.toContain('FF0000');
  });

  it('xlsx format_cells 设置并更新删除线与文字旋转', async () => {
    const source = createNativeXlsx(
      '格式表',
      '| A |\n|---|\n| 1 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const styled = join(outDir, 'cell-strike-rotate.xlsx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'format_cells',
        props: { range: 'A1', strike: true, text_rotation: 45 },
        output_path: styled,
      },
      { sessionId: 'sess-p23-cell' } as never
    );
    expect(res.status).toBe('success');
    const styles = zipEntry(styled, /^xl\/styles\.xml$/);
    const sheet = zipEntry(styled, /^xl\/worksheets\/sheet1\.xml$/);
    const first = xlsxCellFont(styles, sheet, 'A1');
    expect(first.fontXml).toContain('<strike/>');
    expect(first.xfXml).toContain('textRotation="45"');

    const updated = join(outDir, 'cell-strike-rotate-updated.xlsx');
    const updateRes = await tool.execute(
      {
        file_path: styled,
        op: 'format_cells',
        props: { range: 'A1', strike: false, text_rotation: 90 },
        output_path: updated,
      },
      { sessionId: 'sess-p23-cell-update' } as never
    );
    expect(updateRes.status).toBe('success');
    const updatedStyles = zipEntry(updated, /^xl\/styles\.xml$/);
    const updatedSheet = zipEntry(updated, /^xl\/worksheets\/sheet1\.xml$/);
    const second = xlsxCellFont(updatedStyles, updatedSheet, 'A1');
    expect(second.fontXml).not.toContain('<strike');
    expect(second.xfXml).toContain('textRotation="90"');
  });

  it('pptx format_shape 设置并更新填充与轮廓透明度', async () => {
    const source = createNativePptx('透明演示', '# 标题', dir).filePath;
    const tool = nativeTool();
    const transparent = join(outDir, 'shape-transparent.pptx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: {
          fill_color: '#FF0000',
          fill_transparency: 40,
          line_color: '#00FF00',
          line_width: 3,
          line_transparency: 25,
        },
        output_path: transparent,
      },
      { sessionId: 'sess-p23-transparency' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(transparent, /^ppt\/slides\/slide1\.xml$/);
    expect(xml).toContain(
      '<a:solidFill><a:srgbClr val="FF0000"><a:alpha val="60000"/></a:srgbClr></a:solidFill>'
    );
    const lnXml = /<a:ln\b[^>]*>[\s\S]*?<\/a:ln>/.exec(xml)?.[0] ?? '';
    expect(lnXml).toContain(
      '<a:solidFill><a:srgbClr val="00FF00"><a:alpha val="75000"/></a:srgbClr></a:solidFill>'
    );

    const updated = join(outDir, 'shape-transparent-updated.pptx');
    const updateRes = await tool.execute(
      {
        file_path: transparent,
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: { fill_transparency: 20, line_transparency: 0 },
        output_path: updated,
      },
      { sessionId: 'sess-p23-transparency-update' } as never
    );
    expect(updateRes.status).toBe('success');
    const updatedXml = zipEntry(updated, /^ppt\/slides\/slide1\.xml$/);
    expect(updatedXml).toContain(
      '<a:solidFill><a:srgbClr val="FF0000"><a:alpha val="80000"/></a:srgbClr></a:solidFill>'
    );
    expect(updatedXml).not.toContain('<a:alpha val="60000"');
    expect(updatedXml).not.toContain('<a:alpha val="75000"');
    const updatedLn =
      /<a:ln\b[^>]*>[\s\S]*?<\/a:ln>/.exec(updatedXml)?.[0] ?? '';
    expect(updatedLn).toContain('<a:srgbClr val="00FF00"/>');
    expect(updatedLn).not.toContain('<a:alpha');
  });

  it('新能力非法参数失败；officecli 可用仍原生不调 runner', async () => {
    const docx = createNativeDocx('校验文档', '正文', dir).filePath;
    const xlsx = createNativeXlsx(
      '校验表',
      '| A |\n|---|\n| 1 |',
      dir
    ).filePath;
    const pptx = createNativePptx('校验演示', '# 标题', dir).filePath;
    const tool = nativeTool();

    for (const props of [
      { paragraph_border_style: 'wavy' },
      { paragraph_border_color: '#FF0000' },
      { paragraph_border_size: 1 },
      { paragraph_border_style: 'single', paragraph_border_color: 'red' },
      { paragraph_border_style: 'single', paragraph_border_size: 20 },
    ]) {
      const res = await tool.execute(
        {
          file_path: docx,
          op: 'format_paragraph',
          path: '/body/p[1]',
          props,
          output_path: join(outDir, `bad-border-${JSON.stringify(props)}.docx`),
        },
        { sessionId: 'sess-p23-bad-border' } as never
      );
      expect(res.status).toBe('failure');
    }
    for (const props of [
      { range: 'A1', strike: 'yes' },
      { range: 'A1', text_rotation: -1 },
      { range: 'A1', text_rotation: 181 },
      { range: 'A1', text_rotation: 45.5 },
    ]) {
      const res = await tool.execute(
        {
          file_path: xlsx,
          op: 'format_cells',
          props,
          output_path: join(outDir, `bad-cell-${JSON.stringify(props)}.xlsx`),
        },
        { sessionId: 'sess-p23-bad-cell' } as never
      );
      expect(res.status).toBe('failure');
    }
    for (const props of [
      { fill_transparency: -1 },
      { fill_transparency: 101 },
      { line_transparency: 'x' },
      { fill_color: 'none', fill_transparency: 10 },
      { line_color: 'none', line_transparency: 10 },
      { fill_transparency: 20 },
      { line_transparency: 20 },
    ]) {
      const res = await tool.execute(
        {
          file_path: pptx,
          op: 'format_shape',
          path: '/slide[1]/shape[1]',
          props,
          output_path: join(
            outDir,
            `bad-transparency-${JSON.stringify(props)}.pptx`
          ),
        },
        { sessionId: 'sess-p23-bad-transparency' } as never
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
        file_path: xlsx,
        op: 'format_cells',
        props: { range: 'A1', strike: true, text_rotation: 30 },
        output_path: join(outDir, 'native-cell.xlsx'),
      },
      { sessionId: 'sess-p23-native' } as never
    );
    expect(nativeRes.status).toBe('success');
    expect(runnerCalls).toBe(0);
  });
});
