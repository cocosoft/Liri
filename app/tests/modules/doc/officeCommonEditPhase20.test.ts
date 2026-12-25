/**
 * Office 常用编辑（二十批）：docx 单元格边框 + pptx 形状线型/文本锚点
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOfficeEditTool } from '@openliri/office/doc/edit/OfficeEditTool';
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { createNativeDocx, createNativePptx } from '@openliri/tool-office';

function zipEntry(file: string, pattern: RegExp): string {
  const zip = ZipArchive.open(readFileSync(file));
  const name = zip.names().find((entry) => pattern.test(entry))!;
  return zip.readText(name);
}

describe('office:edit 常用编辑（二十批：单元格边框/形状线型与文本锚点）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-p20-'));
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

  it('docx format_table_cell 设置与清除四边边框', async () => {
    const source = createNativeDocx(
      '边框文档',
      '| A | B |\n|---|---|\n| 1 | 2 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const bordered = join(outDir, 'cell-bordered.docx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'format_table_cell',
        path: '/body/tbl[1]/row[1]/cell[1]',
        props: {
          border_style: 'single',
          border_color: '#FF0000',
          border_size: 2,
        },
        output_path: bordered,
      },
      { sessionId: 'sess-p20-border' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(bordered, /^word\/document\.xml$/);
    for (const side of ['top', 'left', 'bottom', 'right']) {
      expect(xml).toContain(
        `<w:${side} w:val="single" w:sz="16" w:space="0" w:color="FF0000"/>`
      );
    }

    const cleared = join(outDir, 'cell-border-cleared.docx');
    const clearRes = await tool.execute(
      {
        file_path: bordered,
        op: 'format_table_cell',
        path: '/body/tbl[1]/row[1]/cell[1]',
        props: { border_style: 'none' },
        output_path: cleared,
      },
      { sessionId: 'sess-p20-border-clear' } as never
    );
    expect(clearRes.status).toBe('success');
    const clearedXml = zipEntry(cleared, /^word\/document\.xml$/);
    expect(clearedXml).toContain('<w:tcBorders>');
    expect(clearedXml).toContain('<w:top w:val="nil"/>');
    expect(clearedXml).not.toContain('w:color="FF0000"');
  });

  it('docx 边框参数非法时明确失败', async () => {
    const source = createNativeDocx(
      '边框校验',
      '| A |\n|---|\n| 1 |',
      dir
    ).filePath;
    const tool = nativeTool();
    for (const props of [
      { border_style: 'wavy' },
      { border_color: '#FF0000' },
      { border_size: 1 },
      { border_style: 'single', border_color: 'red' },
      { border_style: 'single', border_size: 20 },
      { border_style: 'single', border_color: 'none' },
    ]) {
      const res = await tool.execute(
        {
          file_path: source,
          op: 'format_table_cell',
          path: '/body/tbl[1]/row[1]/cell[1]',
          props,
          output_path: join(outDir, `bad-border-${JSON.stringify(props)}.docx`),
        },
        { sessionId: 'sess-p20-bad-border' } as never
      );
      expect(res.status).toBe('failure');
    }
  });

  it('pptx format_shape 设置线型与文本垂直锚点', async () => {
    const source = createNativePptx('样式演示', '# 标题', dir).filePath;
    const tool = nativeTool();
    const styled = join(outDir, 'shape-dashed.pptx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: {
          line_color: '#FF0000',
          line_dash: 'dash',
          text_anchor: 'middle',
        },
        output_path: styled,
      },
      { sessionId: 'sess-p20-line' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(styled, /^ppt\/slides\/slide1\.xml$/);
    expect(xml).toMatch(
      /<a:ln\b[^>]*>[\s\S]*?<a:prstDash val="dash"\/>[\s\S]*?<\/a:ln>/
    );
    expect(xml).toMatch(/<a:bodyPr\b[^>]*anchor="ctr"/);

    const bottom = join(outDir, 'shape-anchored-bottom.pptx');
    const updateRes = await tool.execute(
      {
        file_path: styled,
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: { text_anchor: 'bottom', line_dash: 'dot' },
        output_path: bottom,
      },
      { sessionId: 'sess-p20-bottom' } as never
    );
    expect(updateRes.status).toBe('success');
    const updatedXml = zipEntry(bottom, /^ppt\/slides\/slide1\.xml$/);
    expect(updatedXml).toContain('<a:prstDash val="dot"/>');
    expect(updatedXml).not.toContain('val="dash"');
    expect(updatedXml).toMatch(/<a:bodyPr\b[^>]*anchor="b"/);
  });

  it('pptx 线型/锚点非法参数失败；officecli 可用仍原生不调 runner', async () => {
    const source = createNativePptx('样式校验', '# 标题', dir).filePath;
    const docx = createNativeDocx('文档', '# 标题', dir).filePath;
    const tool = nativeTool();
    for (const props of [
      { line_dash: 'wavy' },
      { text_anchor: 'center' },
      { line_dash: 1 },
    ]) {
      const res = await tool.execute(
        {
          file_path: source,
          op: 'format_shape',
          path: '/slide[1]/shape[1]',
          props,
          output_path: join(outDir, `bad-shape-${JSON.stringify(props)}.pptx`),
        },
        { sessionId: 'sess-p20-bad-shape' } as never
      );
      expect(res.status).toBe('failure');
    }
    const badFormat = await tool.execute(
      {
        file_path: docx,
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: { line_dash: 'dash' },
        output_path: join(outDir, 'bad.docx'),
      },
      { sessionId: 'sess-p20-bad-format' } as never
    );
    expect(badFormat.status).toBe('failure');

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
        file_path: source,
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: { line_dash: 'solid', text_anchor: 'top' },
        output_path: join(outDir, 'native-shape-style.pptx'),
      },
      { sessionId: 'sess-p20-native' } as never
    );
    expect(nativeRes.status).toBe('success');
    expect(runnerCalls).toBe(0);
  });
});
