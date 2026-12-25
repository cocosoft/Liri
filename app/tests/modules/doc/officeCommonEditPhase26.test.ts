/**
 * Office 常用编辑（二十六批）：字符上下标 + 单元格锁定/工作表保护 + 插入预设形状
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

describe('office:edit 常用编辑（二十六批：字符上下标/工作表保护/插入形状）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-p26-'));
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

  it('docx format_paragraph 设置并清除上标/下标', async () => {
    const source = createNativeDocx('上下标', 'E=mc\n正文', dir).filePath;
    const tool = nativeTool();
    const sup = join(outDir, 'paragraph-sup.docx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'format_paragraph',
        path: '/body/p[1]',
        props: { vertical_align: 'superscript' },
        output_path: sup,
      },
      { sessionId: 'sess-p26-sup' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(sup, /^word\/document\.xml$/);
    expect(xml).toContain('<w:vertAlign w:val="superscript"/>');

    const baseline = join(outDir, 'paragraph-baseline.docx');
    const clearRes = await tool.execute(
      {
        file_path: sup,
        op: 'format_paragraph',
        path: '/body/p[1]',
        props: { vertical_align: 'baseline' },
        output_path: baseline,
      },
      { sessionId: 'sess-p26-baseline' } as never
    );
    expect(clearRes.status).toBe('success');
    const clearedXml = zipEntry(baseline, /^word\/document\.xml$/);
    expect(clearedXml).not.toContain('<w:vertAlign');
  });

  it('xlsx 解锁单元格并保护/取消保护工作表', async () => {
    const source = createNativeXlsx(
      '保护表',
      '| A |\n|---|\n| 1 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const unlocked = join(outDir, 'cell-unlocked.xlsx');
    const unlockRes = await tool.execute(
      {
        file_path: source,
        op: 'format_cells',
        props: { range: 'A1', locked: false },
        output_path: unlocked,
      },
      { sessionId: 'sess-p26-unlock' } as never
    );
    expect(unlockRes.status).toBe('success');
    const styles = zipEntry(unlocked, /^xl\/styles\.xml$/);
    expect(styles).toContain('<protection locked="0"/>');
    expect(styles).toContain('applyProtection="1"');

    const filtered = join(outDir, 'sheet-filtered.xlsx');
    const filterRes = await tool.execute(
      {
        file_path: unlocked,
        op: 'auto_filter',
        props: { range: 'A1:A1' },
        output_path: filtered,
      },
      { sessionId: 'sess-p26-filter' } as never
    );
    expect(filterRes.status).toBe('success');

    const protectedFile = join(outDir, 'sheet-protected.xlsx');
    const protectRes = await tool.execute(
      {
        file_path: filtered,
        op: 'set_sheet_protection',
        props: { sheet: '保护表', protected: true },
        output_path: protectedFile,
      },
      { sessionId: 'sess-p26-protect' } as never
    );
    expect(protectRes.status).toBe('success');
    const sheetXml = zipEntry(protectedFile, /^xl\/worksheets\/sheet1\.xml$/);
    expect(sheetXml).toContain(
      '<sheetProtection sheet="1" objects="0" scenarios="0"/>'
    );
    expect(sheetXml.indexOf('<sheetProtection')).toBeLessThan(
      sheetXml.indexOf('<autoFilter')
    );

    const unprotected = join(outDir, 'sheet-unprotected.xlsx');
    const unprotectRes = await tool.execute(
      {
        file_path: protectedFile,
        op: 'set_sheet_protection',
        props: { sheet: '保护表', protected: false },
        output_path: unprotected,
      },
      { sessionId: 'sess-p26-unprotect' } as never
    );
    expect(unprotectRes.status).toBe('success');
    const unprotXml = zipEntry(unprotected, /^xl\/worksheets\/sheet1\.xml$/);
    expect(unprotXml).not.toContain('<sheetProtection');
  });

  it('pptx shape_add 插入预设形状并写入文本与填充/轮廓', async () => {
    const source = createNativePptx('形状演示', '# 标题', dir).filePath;
    const tool = nativeTool();
    const sourceXml = zipEntry(source, /^ppt\/slides\/slide1\.xml$/);
    const shapesBefore = sourceXml.match(/<p:sp\b/g)?.length ?? 0;
    let maxId = 0;
    for (const match of sourceXml.matchAll(/\bid="(\d+)"/g)) {
      maxId = Math.max(maxId, Number(match[1]));
    }
    const added = join(outDir, 'shape-added.pptx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'shape_add',
        props: {
          slide: 1,
          preset: 'ellipse',
          x: 1,
          y: 2,
          width: '2in',
          height: '1.5cm',
          text: '椭圆说明',
          fill_color: '#FF0000',
          line_color: '#00FF00',
        },
        output_path: added,
      },
      { sessionId: 'sess-p26-shape-add' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(added, /^ppt\/slides\/slide1\.xml$/);
    expect(xml.match(/<p:sp\b/g)?.length).toBe(shapesBefore + 1);
    expect(xml).toContain(`id="${maxId + 1}"`);
    expect(xml).toContain('<a:prstGeom prst="ellipse">');
    expect(xml).toContain('<a:off x="914400" y="1828800"/>');
    expect(xml).toContain('<a:ext cx="1828800" cy="540000"/>');
    expect(xml).toContain('椭圆说明');
    expect(xml).toContain('<a:srgbClr val="FF0000"/>');
    expect(xml).toContain('<a:srgbClr val="00FF00"/>');

    const styled = join(outDir, 'shape-added-shadow.pptx');
    const styleRes = await tool.execute(
      {
        file_path: added,
        op: 'format_shape',
        path: `/slide[1]/shape[${shapesBefore + 1}]`,
        props: { shadow: true },
        output_path: styled,
      },
      { sessionId: 'sess-p26-shape-add-style' } as never
    );
    expect(styleRes.status).toBe('success');
    expect(zipEntry(styled, /^ppt\/slides\/slide1\.xml$/)).toContain(
      '<a:outerShdw'
    );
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

    for (const props of [{ vertical_align: 'super' }, { vertical_align: 1 }]) {
      const res = await tool.execute(
        {
          file_path: docx,
          op: 'format_paragraph',
          path: '/body/p[1]',
          props,
          output_path: join(outDir, `bad-script-${JSON.stringify(props)}.docx`),
        },
        { sessionId: 'sess-p26-bad-script' } as never
      );
      expect(res.status).toBe('failure');
    }
    for (const props of [{ range: 'A1', locked: 'yes' }]) {
      const res = await tool.execute(
        {
          file_path: xlsx,
          op: 'format_cells',
          props,
          output_path: join(outDir, `bad-locked-${JSON.stringify(props)}.xlsx`),
        },
        { sessionId: 'sess-p26-bad-locked' } as never
      );
      expect(res.status).toBe('failure');
    }
    for (const props of [
      {},
      { protected: 'yes' },
      { protected: true, sheet: '不存在' },
    ]) {
      const res = await tool.execute(
        {
          file_path: xlsx,
          op: 'set_sheet_protection',
          props,
          output_path: join(
            outDir,
            `bad-protect-${JSON.stringify(props)}.xlsx`
          ),
        },
        { sessionId: 'sess-p26-bad-protect' } as never
      );
      expect(res.status).toBe('failure');
    }
    for (const props of [
      {},
      { slide: 0, preset: 'rect' },
      { slide: 1 },
      { slide: 1, preset: 'unknown' },
      { slide: 1, preset: 'rect', width: 0 },
      { slide: 1, preset: 'rect', height: 'abc' },
      { slide: 9, preset: 'rect' },
      { slide: 1, preset: 'rect', fill_color: 'red' },
      { slide: 1, preset: 'rect', text: 'x'.repeat(2001) },
    ]) {
      const res = await tool.execute(
        {
          file_path: pptx,
          op: 'shape_add',
          props,
          output_path: join(outDir, `bad-shape-${JSON.stringify(props)}.pptx`),
        },
        { sessionId: 'sess-p26-bad-shape' } as never
      );
      expect(res.status).toBe('failure');
    }
    const wrongFormat = await tool.execute(
      {
        file_path: xlsx,
        op: 'shape_add',
        props: { slide: 1, preset: 'rect' },
        output_path: join(outDir, 'bad-format.pptx'),
      },
      { sessionId: 'sess-p26-wrong-format' } as never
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
        op: 'shape_add',
        props: { slide: 1, preset: 'roundRect', text: '原生形状' },
        output_path: join(outDir, 'native-shape-add.pptx'),
      },
      { sessionId: 'sess-p26-native' } as never
    );
    expect(nativeRes.status).toBe('success');
    expect(runnerCalls).toBe(0);
  });
});
