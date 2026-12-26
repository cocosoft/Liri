/**
 * Office 常用编辑（三十一批）：字符间距 + 页眉页脚边距 + 文本删除线/高亮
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

describe('office:edit 常用编辑（三十一批：字符间距/页眉页脚边距/文本删除线与高亮）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-p31-'));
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

  it('docx format_paragraph 写入字符间距并支持 0 清除', async () => {
    const source = createNativeDocx('字距', '正文', dir).filePath;
    const tool = nativeTool();
    const spaced = join(outDir, 'letter-spacing.docx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'format_paragraph',
        path: '/body/p[1]',
        props: { letter_spacing: 1.5 },
        output_path: spaced,
      },
      { sessionId: 'sess-p31-spacing' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(spaced, /^word\/document\.xml$/);
    expect(xml).toContain('<w:spacing w:val="30"/>');

    const cleared = join(outDir, 'letter-spacing-cleared.docx');
    const clearRes = await tool.execute(
      {
        file_path: spaced,
        op: 'format_paragraph',
        path: '/body/p[1]',
        props: { letter_spacing: 0 },
        output_path: cleared,
      },
      { sessionId: 'sess-p31-spacing-clear' } as never
    );
    expect(clearRes.status).toBe('success');
    const clearedXml = zipEntry(cleared, /^word\/document\.xml$/);
    expect(clearedXml).not.toContain('<w:spacing w:val=');
  });

  it('xlsx set_sheet_page_setup 设置页眉与页脚边距', async () => {
    const source = createNativeXlsx(
      '边距表',
      '| A |\n|---|\n| 1 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const out = join(outDir, 'sheet-margins.xlsx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'set_sheet_page_setup',
        props: { margin_header: 1.5, margin_footer: 2.0 },
        output_path: out,
      },
      { sessionId: 'sess-p31-margins' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(out, /^xl\/worksheets\/sheet1\.xml$/);
    expect(xml).toMatch(/<pageMargins\b[^>]*header="0\.591"/);
    expect(xml).toMatch(/<pageMargins\b[^>]*footer="0\.787"/);
    expect(xml.match(/<pageMargins\b/g)?.length).toBe(1);
  });

  it('pptx format_shape 设置删除线与高亮色并支持清除', async () => {
    const source = createNativePptx('文本样式演示', '# 标题', dir).filePath;
    const tool = nativeTool();
    const styled = join(outDir, 'shape-text-style.pptx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: { strike: true, highlight_color: '#FF0' },
        output_path: styled,
      },
      { sessionId: 'sess-p31-style' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(styled, /^ppt\/slides\/slide1\.xml$/);
    expect(xml).toMatch(/<a:rPr\b[^>]*strike="sng"/);
    expect(xml).toContain(
      '<a:highlight><a:srgbClr val="FFFF00"/></a:highlight>'
    );

    const cleared = join(outDir, 'shape-text-style-cleared.pptx');
    const clearRes = await tool.execute(
      {
        file_path: styled,
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: { strike: false, highlight_color: 'none' },
        output_path: cleared,
      },
      { sessionId: 'sess-p31-style-clear' } as never
    );
    expect(clearRes.status).toBe('success');
    const clearedXml = zipEntry(cleared, /^ppt\/slides\/slide1\.xml$/);
    expect(clearedXml).not.toContain('strike="sng"');
    expect(clearedXml).not.toContain('<a:highlight>');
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
      { letter_spacing: 101 },
      { letter_spacing: -11 },
      { letter_spacing: 'x' },
    ]) {
      const res = await tool.execute(
        {
          file_path: docx,
          op: 'format_paragraph',
          path: '/body/p[1]',
          props,
          output_path: join(outDir, `bad-letter-${JSON.stringify(props)}.docx`),
        },
        { sessionId: 'sess-p31-bad-letter' } as never
      );
      expect(res.status).toBe('failure');
    }
    for (const props of [
      { margin_header: 11 },
      { margin_footer: -1 },
      { margin_header: 'x' },
    ]) {
      const res = await tool.execute(
        {
          file_path: xlsx,
          op: 'set_sheet_page_setup',
          props,
          output_path: join(outDir, `bad-margin-${JSON.stringify(props)}.xlsx`),
        },
        { sessionId: 'sess-p31-bad-margin' } as never
      );
      expect(res.status).toBe('failure');
    }
    for (const props of [
      { strike: 'yes' },
      { highlight_color: '#12' },
      { highlight_color: 1 },
    ]) {
      const res = await tool.execute(
        {
          file_path: pptx,
          op: 'format_shape',
          path: '/slide[1]/shape[1]',
          props,
          output_path: join(outDir, `bad-style-${JSON.stringify(props)}.pptx`),
        },
        { sessionId: 'sess-p31-bad-style' } as never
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
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: { strike: true },
        output_path: join(outDir, 'native-style.pptx'),
      },
      { sessionId: 'sess-p31-native' } as never
    );
    expect(nativeRes.status).toBe('success');
    expect(runnerCalls).toBe(0);
  });
});
