/**
 * Office 常用编辑（十六批）：pptx 形状填充/边线 + docx 段落缩进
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

describe('office:edit 常用编辑（十六批：形状外观/段落缩进）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-p16-'));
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

  it('pptx format_shape 设置/清除形状填充与轮廓', async () => {
    const source = createNativePptx('形状演示', '# 标题', dir).filePath;
    const tool = nativeTool();
    const styled = join(outDir, 'shape-styled.pptx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: {
          fill_color: '#FFE699',
          line_color: '#FF0000',
          line_width: 2,
        },
        output_path: styled,
      },
      { sessionId: 'sess-p16-shape' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(styled, /^ppt\/slides\/slide1\.xml$/);
    expect(xml).toContain(
      '<a:solidFill><a:srgbClr val="FFE699"/></a:solidFill>'
    );
    expect(xml).toContain('<a:ln w="25400">');
    expect(xml).toContain('<a:srgbClr val="FF0000"/>');

    const cleared = join(outDir, 'shape-cleared.pptx');
    const clearRes = await tool.execute(
      {
        file_path: styled,
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: { fill_color: 'none', line_color: 'none' },
        output_path: cleared,
      },
      { sessionId: 'sess-p16-shape-clear' } as never
    );
    expect(clearRes.status).toBe('success');
    const clearedXml = zipEntry(cleared, /^ppt\/slides\/slide1\.xml$/);
    expect(clearedXml).toContain('<a:noFill/>');
    expect(clearedXml).not.toContain('val="FFE699"');
    expect(clearedXml).not.toContain('val="FF0000"');
  });

  it('pptx format_shape 非法颜色/宽度/格式明确失败', async () => {
    const source = createNativePptx('形状校验', '# 标题', dir).filePath;
    const docx = createNativeDocx('文档', '# 标题', dir).filePath;
    const tool = nativeTool();
    for (const props of [
      { fill_color: 'yellow' },
      { line_color: '#FF0000', line_width: 0 },
      { line_width: 2 },
      { line_color: 'none', line_width: 30 },
    ]) {
      const res = await tool.execute(
        {
          file_path: source,
          op: 'format_shape',
          path: '/slide[1]/shape[1]',
          props,
          output_path: join(outDir, `bad-${JSON.stringify(props)}.pptx`),
        },
        { sessionId: 'sess-p16-bad-shape' } as never
      );
      expect(res.status).toBe('failure');
    }
    const badFormat = await tool.execute(
      {
        file_path: docx,
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: { fill_color: '#FFE699' },
        output_path: join(outDir, 'bad.docx'),
      },
      { sessionId: 'sess-p16-bad-format' } as never
    );
    expect(badFormat.status).toBe('failure');
  });

  it('docx format_paragraph 设置左右缩进与首行/悬挂缩进', async () => {
    const source = createNativeDocx('缩进文档', '# 正文段落', dir).filePath;
    const tool = nativeTool();
    const indented = join(outDir, 'indented.docx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'format_paragraph',
        path: '/body/p[1]',
        props: {
          left_indent: 1,
          right_indent: 0.5,
          first_line_indent: 0.74,
        },
        output_path: indented,
      },
      { sessionId: 'sess-p16-indent' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(indented, /^word\/document\.xml$/);
    expect(xml).toMatch(/<w:ind\b[^>]*w:left="567"/);
    expect(xml).toMatch(/<w:ind\b[^>]*w:right="283"/);
    expect(xml).toMatch(/<w:ind\b[^>]*w:firstLine="420"/);

    const hanging = join(outDir, 'hanging.docx');
    const hangingRes = await tool.execute(
      {
        file_path: indented,
        op: 'format_paragraph',
        path: '/body/p[1]',
        props: { first_line_indent: -0.5 },
        output_path: hanging,
      },
      { sessionId: 'sess-p16-hanging' } as never
    );
    expect(hangingRes.status).toBe('success');
    const hangingXml = zipEntry(hanging, /^word\/document\.xml$/);
    expect(hangingXml).toMatch(/<w:ind\b[^>]*w:hanging="283"/);
    expect(hangingXml).not.toMatch(/<w:ind\b[^>]*w:firstLine=/);
  });

  it('docx 缩进参数非法失败；officecli 可用仍原生不调 runner', async () => {
    const source = createNativeDocx('缩进校验', '# 正文', dir).filePath;
    const tool = nativeTool();
    for (const props of [
      { left_indent: -1 },
      { right_indent: 11 },
      { first_line_indent: 20 },
    ]) {
      const res = await tool.execute(
        {
          file_path: source,
          op: 'format_paragraph',
          path: '/body/p[1]',
          props,
          output_path: join(outDir, `bad-${JSON.stringify(props)}.docx`),
        },
        { sessionId: 'sess-p16-bad-indent' } as never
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
    const out = join(outDir, 'native-indent.docx');
    const nativeRes = await cliTool.execute(
      {
        file_path: source,
        op: 'format_paragraph',
        path: '/body/p[1]',
        props: { left_indent: 0.5 },
        output_path: out,
      },
      { sessionId: 'sess-p16-native' } as never
    );
    expect(nativeRes.status).toBe('success');
    expect(runnerCalls).toBe(0);
  });
});
