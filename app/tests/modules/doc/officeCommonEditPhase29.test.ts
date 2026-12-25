/**
 * Office 常用编辑（二十九批）：全部/小型大写 + 打印选项 + 文本方向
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

describe('office:edit 常用编辑（二十九批：大小写/打印选项/文本方向）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-p29-'));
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

  it('docx format_paragraph 设置并清除全部大写/小型大写', async () => {
    const source = createNativeDocx('大小写', 'hello world', dir).filePath;
    const tool = nativeTool();
    const capped = join(outDir, 'caps.docx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'format_paragraph',
        path: '/body/p[1]',
        props: { all_caps: true, small_caps: true },
        output_path: capped,
      },
      { sessionId: 'sess-p29-caps' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(capped, /^word\/document\.xml$/);
    expect(xml).toContain('<w:caps/>');
    expect(xml).toContain('<w:smallCaps/>');

    const cleared = join(outDir, 'caps-cleared.docx');
    const clearRes = await tool.execute(
      {
        file_path: capped,
        op: 'format_paragraph',
        path: '/body/p[1]',
        props: { all_caps: false, small_caps: false },
        output_path: cleared,
      },
      { sessionId: 'sess-p29-caps-clear' } as never
    );
    expect(clearRes.status).toBe('success');
    const clearedXml = zipEntry(cleared, /^word\/document\.xml$/);
    expect(clearedXml).not.toContain('<w:caps');
    expect(clearedXml).not.toContain('<w:smallCaps');
  });

  it('xlsx set_sheet_page_setup 设置打印选项并保持顺序', async () => {
    const source = createNativeXlsx(
      '打印表',
      '| A |\n|---|\n| 1 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const configured = join(outDir, 'sheet-print-options.xlsx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'set_sheet_page_setup',
        props: {
          margin_top: 2.54,
          orientation: 'landscape',
          print_gridlines: true,
          center_horizontally: true,
          center_vertically: false,
        },
        output_path: configured,
      },
      { sessionId: 'sess-p29-print-options' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(configured, /^xl\/worksheets\/sheet1\.xml$/);
    expect(xml).toContain(
      '<printOptions gridLines="1" horizontalCentered="1" verticalCentered="0"/>'
    );
    expect(xml.indexOf('<printOptions')).toBeLessThan(
      xml.indexOf('<pageMargins')
    );
    expect(xml.indexOf('<pageMargins')).toBeLessThan(xml.indexOf('<pageSetup'));

    const updated = join(outDir, 'sheet-print-options-updated.xlsx');
    const updateRes = await tool.execute(
      {
        file_path: configured,
        op: 'set_sheet_page_setup',
        props: { print_gridlines: false },
        output_path: updated,
      },
      { sessionId: 'sess-p29-print-options-update' } as never
    );
    expect(updateRes.status).toBe('success');
    const updatedXml = zipEntry(updated, /^xl\/worksheets\/sheet1\.xml$/);
    expect(updatedXml.match(/<printOptions\b/g)?.length).toBe(1);
    expect(updatedXml).toMatch(/<printOptions\b[^>]*gridLines="0"/);
    expect(updatedXml).toMatch(/<printOptions\b[^>]*horizontalCentered="1"/);
  });

  it('pptx format_shape 设置并恢复文本方向', async () => {
    const source = createNativePptx('方向演示', '# 标题', dir).filePath;
    const tool = nativeTool();
    const vertical = join(outDir, 'shape-vertical.pptx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: { text_direction: 'vertical270', text_anchor: 'top' },
        output_path: vertical,
      },
      { sessionId: 'sess-p29-vertical' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(vertical, /^ppt\/slides\/slide1\.xml$/);
    const bodyPr = /<a:bodyPr\b[^>]*\/?>/.exec(xml)?.[0] ?? '';
    expect(bodyPr).toContain('vert="vert270"');
    expect(bodyPr).toContain('anchor="t"');

    const horizontal = join(outDir, 'shape-horizontal.pptx');
    const updateRes = await tool.execute(
      {
        file_path: vertical,
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: { text_direction: 'horizontal' },
        output_path: horizontal,
      },
      { sessionId: 'sess-p29-horizontal' } as never
    );
    expect(updateRes.status).toBe('success');
    const updatedBodyPr =
      /<a:bodyPr\b[^>]*\/?>/.exec(
        zipEntry(horizontal, /^ppt\/slides\/slide1\.xml$/)
      )?.[0] ?? '';
    expect(updatedBodyPr).not.toContain('vert=');
    expect(updatedBodyPr).toContain('anchor="t"');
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

    for (const props of [{ all_caps: 'yes' }, { small_caps: 1 }]) {
      const res = await tool.execute(
        {
          file_path: docx,
          op: 'format_paragraph',
          path: '/body/p[1]',
          props,
          output_path: join(outDir, `bad-caps-${JSON.stringify(props)}.docx`),
        },
        { sessionId: 'sess-p29-bad-caps' } as never
      );
      expect(res.status).toBe('failure');
    }
    for (const props of [
      { print_gridlines: 'yes' },
      { center_horizontally: 1 },
      { center_vertically: 'true' },
    ]) {
      const res = await tool.execute(
        {
          file_path: xlsx,
          op: 'set_sheet_page_setup',
          props,
          output_path: join(
            outDir,
            `bad-print-options-${JSON.stringify(props)}.xlsx`
          ),
        },
        { sessionId: 'sess-p29-bad-print-options' } as never
      );
      expect(res.status).toBe('failure');
    }
    for (const props of [
      { text_direction: 'diagonal' },
      { text_direction: 1 },
    ]) {
      const res = await tool.execute(
        {
          file_path: pptx,
          op: 'format_shape',
          path: '/slide[1]/shape[1]',
          props,
          output_path: join(
            outDir,
            `bad-text-direction-${JSON.stringify(props)}.pptx`
          ),
        },
        { sessionId: 'sess-p29-bad-text-direction' } as never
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
        props: { text_direction: 'vertical' },
        output_path: join(outDir, 'native-text-direction.pptx'),
      },
      { sessionId: 'sess-p29-native' } as never
    );
    expect(nativeRes.status).toBe('success');
    expect(runnerCalls).toBe(0);
  });
});
