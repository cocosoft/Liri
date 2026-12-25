/**
 * Office 常用编辑（二十四批）：单元格内边距 + 下拉列表数据验证 + 形状换行/线条箭头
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

describe('office:edit 常用编辑（二十四批：单元格内边距/数据验证/形状换行与线条箭头）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-p24-'));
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

  it('docx format_table_cell 设置并增量更新单元格内边距', async () => {
    const source = createNativeDocx(
      '内边距文档',
      '| A | B |\n|---|---|\n| 1 | 2 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const padded = join(outDir, 'cell-padding.docx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'format_table_cell',
        path: '/body/tbl[1]/row[1]/cell[1]',
        props: { margin_top: 0.2, margin_left: 0.1 },
        output_path: padded,
      },
      { sessionId: 'sess-p24-padding' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(padded, /^word\/document\.xml$/);
    expect(xml).toContain('<w:tcMar>');
    expect(xml).toContain('<w:top w:w="113" w:type="dxa"/>');
    expect(xml).toContain('<w:left w:w="57" w:type="dxa"/>');

    const updated = join(outDir, 'cell-padding-updated.docx');
    const updateRes = await tool.execute(
      {
        file_path: padded,
        op: 'format_table_cell',
        path: '/body/tbl[1]/row[1]/cell[1]',
        props: { margin_bottom: 0.3, margin_right: 0.5 },
        output_path: updated,
      },
      { sessionId: 'sess-p24-padding-update' } as never
    );
    expect(updateRes.status).toBe('success');
    const updatedXml = zipEntry(updated, /^word\/document\.xml$/);
    expect(updatedXml).toContain('<w:top w:w="113" w:type="dxa"/>');
    expect(updatedXml).toContain('<w:left w:w="57" w:type="dxa"/>');
    expect(updatedXml).toContain('<w:bottom w:w="170" w:type="dxa"/>');
    expect(updatedXml).toContain('<w:right w:w="283" w:type="dxa"/>');
    expect(updatedXml.match(/<w:tcMar>/g)?.length).toBe(1);
  });

  it('xlsx set_data_validation 设置列表、覆盖同区域并保留其它验证', async () => {
    const source = createNativeXlsx(
      '验证表',
      '| A | B |\n|---|---|\n| 1 | 2 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const listed = join(outDir, 'validation-list.xlsx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'set_data_validation',
        props: {
          range: 'A1:A5',
          values: ['是', '否'],
          allow_blank: false,
        },
        output_path: listed,
      },
      { sessionId: 'sess-p24-validation' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(listed, /^xl\/worksheets\/sheet1\.xml$/);
    expect(xml).toContain('<dataValidations count="1">');
    expect(xml).toContain('allowBlank="0"');
    expect(xml).toContain('sqref="A1:A5"');
    expect(xml).toContain('&quot;是,否&quot;');

    const replaced = join(outDir, 'validation-replaced.xlsx');
    const replaceRes = await tool.execute(
      {
        file_path: listed,
        op: 'set_data_validation',
        props: { range: 'A1:A5', values: '=$D$1:$D$5', allow_blank: true },
        output_path: replaced,
      },
      { sessionId: 'sess-p24-validation-replace' } as never
    );
    expect(replaceRes.status).toBe('success');
    const replacedXml = zipEntry(replaced, /^xl\/worksheets\/sheet1\.xml$/);
    expect(replacedXml).toContain('<dataValidations count="1">');
    expect(replacedXml).toContain('allowBlank="1"');
    expect(replacedXml).toContain('<formula1>=$D$1:$D$5</formula1>');
    expect(replacedXml).not.toContain('&quot;是,否&quot;');

    const additional = join(outDir, 'validation-additional.xlsx');
    const addRes = await tool.execute(
      {
        file_path: replaced,
        op: 'set_data_validation',
        props: { range: 'B1:B3', values: '甲,乙,丙' },
        output_path: additional,
      },
      { sessionId: 'sess-p24-validation-add' } as never
    );
    expect(addRes.status).toBe('success');
    const additionalXml = zipEntry(additional, /^xl\/worksheets\/sheet1\.xml$/);
    expect(additionalXml).toContain('<dataValidations count="2">');
    expect(additionalXml).toContain('sqref="A1:A5"');
    expect(additionalXml).toContain('sqref="B1:B3"');
  });

  it('pptx format_shape 设置文本换行与线条起止箭头', async () => {
    const source = createNativePptx('箭头演示', '# 标题', dir).filePath;
    const tool = nativeTool();
    const styled = join(outDir, 'shape-arrows.pptx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: {
          line_color: '#FF0000',
          line_width: 2,
          line_dash: 'dash',
          line_head_arrow: 'triangle',
          line_tail_arrow: 'arrow',
          text_wrap: 'none',
          text_anchor: 'bottom',
        },
        output_path: styled,
      },
      { sessionId: 'sess-p24-arrows' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(styled, /^ppt\/slides\/slide1\.xml$/);
    const lnXml = /<a:ln\b[^>]*>[\s\S]*?<\/a:ln>/.exec(xml)?.[0] ?? '';
    expect(lnXml).toContain('<a:headEnd type="triangle" w="med" len="med"/>');
    expect(lnXml).toContain('<a:tailEnd type="arrow" w="med" len="med"/>');
    expect(lnXml.indexOf('<a:headEnd')).toBeLessThan(
      lnXml.indexOf('<a:tailEnd')
    );
    expect(xml).toMatch(/<a:bodyPr\b[^>]*wrap="none"/);
    expect(xml).toMatch(/<a:bodyPr\b[^>]*anchor="b"/);

    const updated = join(outDir, 'shape-arrows-updated.pptx');
    const updateRes = await tool.execute(
      {
        file_path: styled,
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: {
          line_head_arrow: 'none',
          line_tail_arrow: 'diamond',
          text_wrap: 'square',
        },
        output_path: updated,
      },
      { sessionId: 'sess-p24-arrows-update' } as never
    );
    expect(updateRes.status).toBe('success');
    const updatedXml = zipEntry(updated, /^ppt\/slides\/slide1\.xml$/);
    const updatedLn =
      /<a:ln\b[^>]*>[\s\S]*?<\/a:ln>/.exec(updatedXml)?.[0] ?? '';
    expect(updatedLn).not.toContain('<a:headEnd');
    expect(updatedLn).toContain(
      '<a:tailEnd type="diamond" w="med" len="med"/>'
    );
    expect(updatedXml).toMatch(/<a:bodyPr\b[^>]*wrap="square"/);
    expect(updatedXml).toMatch(/<a:bodyPr\b[^>]*anchor="b"/);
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
      { margin_top: -1 },
      { margin_top: 11 },
      { margin_left: 'x' },
    ]) {
      const res = await tool.execute(
        {
          file_path: docx,
          op: 'format_table_cell',
          path: '/body/tbl[1]/row[1]/cell[1]',
          props,
          output_path: join(outDir, `bad-margin-${JSON.stringify(props)}.docx`),
        },
        { sessionId: 'sess-p24-bad-margin' } as never
      );
      expect(res.status).toBe('failure');
    }
    for (const props of [
      {},
      { range: 'A1' },
      { range: 'bad', values: ['a'] },
      { range: 'A1', values: [] },
      { range: 'A1', values: ['a,b'] },
      { range: 'A1', values: '=' },
      { range: 'A1', values: ['a'], allow_blank: 'yes' },
      { range: 'A1', values: ['a'], sheet: '不存在' },
    ]) {
      const res = await tool.execute(
        {
          file_path: xlsx,
          op: 'set_data_validation',
          props,
          output_path: join(outDir, `bad-dv-${JSON.stringify(props)}.xlsx`),
        },
        { sessionId: 'sess-p24-bad-dv' } as never
      );
      expect(res.status).toBe('failure');
    }
    for (const props of [
      { text_wrap: 'nowrap' },
      { line_head_arrow: 'circle' },
      { line_tail_arrow: 1 },
    ]) {
      const res = await tool.execute(
        {
          file_path: pptx,
          op: 'format_shape',
          path: '/slide[1]/shape[1]',
          props,
          output_path: join(outDir, `bad-shape-${JSON.stringify(props)}.pptx`),
        },
        { sessionId: 'sess-p24-bad-shape' } as never
      );
      expect(res.status).toBe('failure');
    }
    const wrongFormat = await tool.execute(
      {
        file_path: docx,
        op: 'set_data_validation',
        props: { range: 'A1', values: ['a'] },
        output_path: join(outDir, 'bad-format.xlsx'),
      },
      { sessionId: 'sess-p24-wrong-format' } as never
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
        file_path: xlsx,
        op: 'set_data_validation',
        props: { range: 'A1', values: ['是', '否'] },
        output_path: join(outDir, 'native-dv.xlsx'),
      },
      { sessionId: 'sess-p24-native' } as never
    );
    expect(nativeRes.status).toBe('success');
    expect(runnerCalls).toBe(0);
  });
});
