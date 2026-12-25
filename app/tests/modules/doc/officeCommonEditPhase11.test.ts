/**
 * Office 常用编辑（十一批）：pptx 幻灯片背景/尺寸 + docx 分页符
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOfficeEditTool } from '@openliri/office/doc/edit/OfficeEditTool';
import { extractDocument } from '@openliri/infra/media/doc/documentReadService';
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { createNativeDocx, createNativePptx } from '@openliri/tool-office';

function readPart(file: string, part: string): string {
  return ZipArchive.open(readFileSync(file)).readText(part);
}

describe('office:edit 常用编辑（十一批：pptx 背景/尺寸 + docx 分页符）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-p11-'));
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

  it('slide_background：指定页设置/替换/清除背景且不影响其他页', async () => {
    const source = createNativePptx(
      '背景演示',
      '# 第一页\n\n---\n\n# 第二页',
      dir
    ).filePath;
    const tool = nativeTool();
    const setOut = join(outDir, 'bg-set.pptx');
    const setResult = await tool.execute(
      {
        file_path: source,
        op: 'slide_background',
        props: { index: 1, color: '#FFE699' },
        output_path: setOut,
      },
      { sessionId: 'sess-p11-bg-set' } as never
    );
    expect(setResult.status).toBe('success');
    const slide1 = readPart(setOut, 'ppt/slides/slide1.xml');
    const slide2 = readPart(setOut, 'ppt/slides/slide2.xml');
    expect(slide1).toContain('<a:srgbClr val="FFE699"/>');
    expect(slide1).toContain('<p:bg><p:bgPr><a:solidFill>');
    expect(slide1.indexOf('<p:bg')).toBeLessThan(slide1.indexOf('<p:spTree'));
    expect(slide2).not.toContain('<p:bg');

    const replaceOut = join(outDir, 'bg-replace.pptx');
    const replaceResult = await tool.execute(
      {
        file_path: setOut,
        op: 'slide_background',
        props: { index: 1, color: '#00f' },
        output_path: replaceOut,
      },
      { sessionId: 'sess-p11-bg-replace' } as never
    );
    expect(replaceResult.status).toBe('success');
    const slide1Replaced = readPart(replaceOut, 'ppt/slides/slide1.xml');
    expect(slide1Replaced).toContain('<a:srgbClr val="0000FF"/>');
    expect(slide1Replaced).not.toContain('FFE699');
    expect(slide1Replaced.match(/<p:bg\b/g)?.length).toBe(1);

    const clearOut = join(outDir, 'bg-clear.pptx');
    const clearResult = await tool.execute(
      {
        file_path: replaceOut,
        op: 'slide_background',
        props: { index: 1, color: 'none' },
        output_path: clearOut,
      },
      { sessionId: 'sess-p11-bg-clear' } as never
    );
    expect(clearResult.status).toBe('success');
    const slide1Cleared = readPart(clearOut, 'ppt/slides/slide1.xml');
    expect(slide1Cleared).not.toContain('<p:bg');
  }, 30000);

  it('slide_size：预设 16:9 / 4:3 与自定义英寸尺寸', async () => {
    const source = createNativePptx('尺寸演示', '# 标题', dir).filePath;
    const tool = nativeTool();
    const wideOut = join(outDir, 'size-wide.pptx');
    const wide = await tool.execute(
      {
        file_path: source,
        op: 'slide_size',
        props: { preset: '16:9' },
        output_path: wideOut,
      },
      { sessionId: 'sess-p11-size-wide' } as never
    );
    expect(wide.status).toBe('success');
    const presWide = readPart(wideOut, 'ppt/presentation.xml');
    expect(presWide).toContain('cx="12192000"');
    expect(presWide).toContain('cy="6858000"');

    const standardOut = join(outDir, 'size-standard.pptx');
    const standard = await tool.execute(
      {
        file_path: wideOut,
        op: 'slide_size',
        props: { preset: '4:3' },
        output_path: standardOut,
      },
      { sessionId: 'sess-p11-size-standard' } as never
    );
    expect(standard.status).toBe('success');
    const presStandard = readPart(standardOut, 'ppt/presentation.xml');
    expect(presStandard).toContain('cx="9144000"');
    expect(presStandard).toContain('cy="6858000"');

    const customOut = join(outDir, 'size-custom.pptx');
    const custom = await tool.execute(
      {
        file_path: standardOut,
        op: 'slide_size',
        props: { width: '10in', height: '5in' },
        output_path: customOut,
      },
      { sessionId: 'sess-p11-size-custom' } as never
    );
    expect(custom.status).toBe('success');
    const presCustom = readPart(customOut, 'ppt/presentation.xml');
    expect(presCustom).toContain('cx="9144000"');
    expect(presCustom).toContain('cy="4572000"');
  }, 30000);

  it('docx：add type=page_break 在正文末尾 sectPr 前插入分页符', async () => {
    const source = createNativeDocx(
      '分页文档',
      '# 标题\n\n正文第一段',
      dir
    ).filePath;
    const out = join(outDir, 'page-break.docx');
    const result = await nativeTool().execute(
      {
        file_path: source,
        op: 'add',
        parent: '/body',
        type: 'page_break',
        output_path: out,
      },
      { sessionId: 'sess-p11-pagebreak' } as never
    );
    expect(result.status).toBe('success');
    const docXml = readPart(out, 'word/document.xml');
    expect(docXml).toContain('<w:br w:type="page"/>');
    const breakIndex = docXml.indexOf('<w:br w:type="page"/>');
    const sectIndex = docXml.lastIndexOf('<w:sectPr');
    if (sectIndex >= 0) expect(breakIndex).toBeLessThan(sectIndex);
    const text = (await extractDocument(out)).markdown ?? '';
    expect(text).toContain('标题');
    expect(text).toContain('正文第一段');

    const defaultParentOut = join(outDir, 'page-break-default.docx');
    const defaultParent = await nativeTool().execute(
      {
        file_path: source,
        op: 'add',
        type: 'page_break',
        output_path: defaultParentOut,
      },
      { sessionId: 'sess-p11-pagebreak-default' } as never
    );
    expect(defaultParent.status).toBe('success');
    expect(readPart(defaultParentOut, 'word/document.xml')).toContain(
      '<w:br w:type="page"/>'
    );
  }, 30000);

  it('非法幻灯片页码/颜色/尺寸与错误格式明确失败', async () => {
    const pptxSource = createNativePptx('校验演示', '# 标题', dir).filePath;
    const docxSource = createNativeDocx('校验文档', '# 标题', dir).filePath;
    const tool = nativeTool();
    const missingSlide = await tool.execute(
      {
        file_path: pptxSource,
        op: 'slide_background',
        props: { index: 9, color: '#FFFFFF' },
        output_path: join(outDir, 'bg-missing.pptx'),
      },
      { sessionId: 'sess-p11-bad-slide' } as never
    );
    expect(missingSlide.status).toBe('failure');
    expect(String(missingSlide.errorOutput)).toContain('找不到第 9 张幻灯片');
    const badColor = await tool.execute(
      {
        file_path: pptxSource,
        op: 'slide_background',
        props: { index: 1, color: 'red' },
        output_path: join(outDir, 'bg-bad-color.pptx'),
      },
      { sessionId: 'sess-p11-bad-color' } as never
    );
    expect(badColor.status).toBe('failure');
    const wrongFormatBg = await tool.execute(
      {
        file_path: docxSource,
        op: 'slide_background',
        props: { index: 1, color: '#FFFFFF' },
        output_path: join(outDir, 'bg-bad.docx'),
      },
      { sessionId: 'sess-p11-bg-format' } as never
    );
    expect(wrongFormatBg.status).toBe('failure');
    expect(String(wrongFormatBg.errorOutput)).toContain('仅支持 pptx');

    for (const props of [
      { preset: '21:9' },
      { preset: '16:9', width: '10in', height: '5in' },
      { width: '10in' },
      { width: '100in', height: '5in' },
    ]) {
      const res = await tool.execute(
        {
          file_path: pptxSource,
          op: 'slide_size',
          props,
          output_path: join(outDir, `size-bad-${JSON.stringify(props)}.pptx`),
        },
        { sessionId: 'sess-p11-bad-size' } as never
      );
      expect(res.status).toBe('failure');
    }
    const wrongFormatSize = await tool.execute(
      {
        file_path: docxSource,
        op: 'slide_size',
        props: { preset: '16:9' },
        output_path: join(outDir, 'size-bad.docx'),
      },
      { sessionId: 'sess-p11-size-format' } as never
    );
    expect(wrongFormatSize.status).toBe('failure');
    expect(String(wrongFormatSize.errorOutput)).toContain('仅支持 pptx');

    const badParent = await tool.execute(
      {
        file_path: docxSource,
        op: 'add',
        parent: '/body/p[1]',
        type: 'page_break',
        output_path: join(outDir, 'page-break-bad.docx'),
      },
      { sessionId: 'sess-p11-pagebreak-bad' } as never
    );
    expect(badParent.status).toBe('failure');
    expect(String(badParent.errorOutput)).toContain('parent=/body');
  }, 30000);

  it('slide_background / slide_size 在 officecli 可用时仍走原生不调用 runner', async () => {
    const source = createNativePptx('原生演示', '# 标题', dir).filePath;
    let runnerCalls = 0;
    const withCli = createOfficeEditTool({
      isAvailable: async () => true,
      runner: async () => {
        runnerCalls += 1;
        return { ok: false, error: '不应调用 officecli' };
      },
      resolveOutputDir: () => outDir,
    });
    const bg = await withCli.execute(
      {
        file_path: source,
        op: 'slide_background',
        props: { index: 1, color: '#FFFFFF' },
        output_path: join(outDir, 'native-bg.pptx'),
      },
      { sessionId: 'sess-p11-native-bg' } as never
    );
    expect(bg.status).toBe('success');
    expect((bg.data as { fallback?: string }).fallback).toBe('native-ooxml');
    const size = await withCli.execute(
      {
        file_path: source,
        op: 'slide_size',
        props: { preset: '16:9' },
        output_path: join(outDir, 'native-size.pptx'),
      },
      { sessionId: 'sess-p11-native-size' } as never
    );
    expect(size.status).toBe('success');
    expect((size.data as { fallback?: string }).fallback).toBe('native-ooxml');
    expect(runnerCalls).toBe(0);
  }, 30000);
});
