/**
 * Office 常用编辑（三十批）：行距规则 + 打印缩放比例 + 形状名称/替代文字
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

describe('office:edit 常用编辑（三十批：行距规则/缩放比例/形状元数据）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-p30-'));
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

  it('docx format_paragraph 按 line_spacing_rule 写入倍数/固定值/最小值', async () => {
    const source = createNativeDocx('行距', '正文', dir).filePath;
    const tool = nativeTool();
    const cases = [
      {
        name: 'exact',
        props: { line_spacing_rule: 'exact', line_spacing: 24 },
        line: '480',
        rule: 'exact',
      },
      {
        name: 'atLeast',
        props: { line_spacing_rule: 'atLeast', line_spacing: 18 },
        line: '360',
        rule: 'atLeast',
      },
      {
        name: 'multiple',
        props: { line_spacing_rule: 'multiple', line_spacing: 1.5 },
        line: '360',
        rule: 'auto',
      },
    ];
    for (const item of cases) {
      const out = join(outDir, `spacing-${item.name}.docx`);
      const res = await tool.execute(
        {
          file_path: source,
          op: 'format_paragraph',
          path: '/body/p[1]',
          props: item.props,
          output_path: out,
        },
        { sessionId: `sess-p30-${item.name}` } as never
      );
      expect(res.status).toBe('success');
      const xml = zipEntry(out, /^word\/document\.xml$/);
      expect(xml).toContain(`w:line="${item.line}"`);
      expect(xml).toContain(`w:lineRule="${item.rule}"`);
    }
  });

  it('xlsx set_sheet_page_setup 设置并更新缩放比例', async () => {
    const source = createNativeXlsx(
      '缩放表',
      '| A |\n|---|\n| 1 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const scaled = join(outDir, 'sheet-scale.xlsx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'set_sheet_page_setup',
        props: { scale: 80 },
        output_path: scaled,
      },
      { sessionId: 'sess-p30-scale' } as never
    );
    expect(res.status).toBe('success');
    expect(zipEntry(scaled, /^xl\/worksheets\/sheet1\.xml$/)).toContain(
      '<pageSetup scale="80"/>'
    );

    const updated = join(outDir, 'sheet-scale-updated.xlsx');
    const updateRes = await tool.execute(
      {
        file_path: scaled,
        op: 'set_sheet_page_setup',
        props: { orientation: 'landscape', scale: 120 },
        output_path: updated,
      },
      { sessionId: 'sess-p30-scale-update' } as never
    );
    expect(updateRes.status).toBe('success');
    const updatedXml = zipEntry(updated, /^xl\/worksheets\/sheet1\.xml$/);
    expect(updatedXml.match(/<pageSetup\b/g)?.length).toBe(1);
    expect(updatedXml).toMatch(/<pageSetup\b[^>]*orientation="landscape"/);
    expect(updatedXml).toMatch(/<pageSetup\b[^>]*scale="120"/);
  });

  it('pptx format_shape 设置形状名称与替代文字并支持清除', async () => {
    const source = createNativePptx('元数据演示', '# 标题', dir).filePath;
    const tool = nativeTool();
    const named = join(outDir, 'shape-meta.pptx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: { shape_name: '标题形状', alt_text: '这是一个标题' },
        output_path: named,
      },
      { sessionId: 'sess-p30-meta' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(named, /^ppt\/slides\/slide1\.xml$/);
    const shapeXml = /<p:sp\b[\s\S]*?<\/p:sp>/.exec(xml)?.[0] ?? '';
    const cNvPr = /<p:cNvPr\b[^>]*>/.exec(shapeXml)?.[0] ?? '';
    expect(cNvPr).toContain('name="标题形状"');
    expect(cNvPr).toContain('descr="这是一个标题"');

    const cleared = join(outDir, 'shape-meta-cleared.pptx');
    const clearRes = await tool.execute(
      {
        file_path: named,
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: { alt_text: '' },
        output_path: cleared,
      },
      { sessionId: 'sess-p30-meta-clear' } as never
    );
    expect(clearRes.status).toBe('success');
    const clearedXml = zipEntry(cleared, /^ppt\/slides\/slide1\.xml$/);
    const clearedShape = /<p:sp\b[\s\S]*?<\/p:sp>/.exec(clearedXml)?.[0] ?? '';
    const clearedCNvPr = /<p:cNvPr\b[^>]*>/.exec(clearedShape)?.[0] ?? '';
    expect(clearedCNvPr).toContain('name="标题形状"');
    expect(clearedCNvPr).not.toContain('descr=');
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
      { line_spacing_rule: 'fixed', line_spacing: 24 },
      { line_spacing_rule: 'exact' },
      { line_spacing_rule: 'exact', line_spacing: 0.5 },
      { line_spacing_rule: 'multiple', line_spacing: 11 },
      { line_spacing_rule: 1, line_spacing: 20 },
    ]) {
      const res = await tool.execute(
        {
          file_path: docx,
          op: 'format_paragraph',
          path: '/body/p[1]',
          props,
          output_path: join(
            outDir,
            `bad-spacing-${JSON.stringify(props)}.docx`
          ),
        },
        { sessionId: 'sess-p30-bad-spacing' } as never
      );
      expect(res.status).toBe('failure');
    }
    for (const props of [
      { scale: 5 },
      { scale: 401 },
      { scale: 1.5 },
      { scale: 'x' },
      { scale: 80, fit_to_width: 1 },
      { scale: 80, fit_to_height: 2 },
    ]) {
      const res = await tool.execute(
        {
          file_path: xlsx,
          op: 'set_sheet_page_setup',
          props,
          output_path: join(outDir, `bad-scale-${JSON.stringify(props)}.xlsx`),
        },
        { sessionId: 'sess-p30-bad-scale' } as never
      );
      expect(res.status).toBe('failure');
    }
    for (const props of [
      { shape_name: '' },
      { shape_name: 1 },
      { shape_name: 'x'.repeat(201) },
      { alt_text: 1 },
      { alt_text: 'x'.repeat(501) },
    ]) {
      const res = await tool.execute(
        {
          file_path: pptx,
          op: 'format_shape',
          path: '/slide[1]/shape[1]',
          props,
          output_path: join(outDir, `bad-meta-${JSON.stringify(props)}.pptx`),
        },
        { sessionId: 'sess-p30-bad-meta' } as never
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
        props: { alt_text: '原生替代文字' },
        output_path: join(outDir, 'native-meta.pptx'),
      },
      { sessionId: 'sess-p30-native' } as never
    );
    expect(nativeRes.status).toBe('success');
    expect(runnerCalls).toBe(0);
  });
});
