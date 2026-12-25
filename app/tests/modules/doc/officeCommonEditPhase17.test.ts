/**
 * Office 常用编辑（十七批）：docx 表格单元格样式 + pptx 形状位置尺寸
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

describe('office:edit 常用编辑（十七批：表格单元格样式/形状位置尺寸）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-p17-'));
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

  it('docx format_table_cell 设置与清除底纹并保留垂直对齐', async () => {
    const source = createNativeDocx(
      '表格文档',
      '| A | B |\n|---|---|\n| 1 | 2 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const styled = join(outDir, 'cell-styled.docx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'format_table_cell',
        path: '/body/tbl[1]/row[1]/cell[1]',
        props: { fill_color: '#FFE699', vertical_alignment: 'center' },
        output_path: styled,
      },
      { sessionId: 'sess-p17-cell' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(styled, /^word\/document\.xml$/);
    expect(xml).toContain(
      '<w:shd w:val="clear" w:color="auto" w:fill="FFE699"/>'
    );
    expect(xml).toContain('<w:vAlign w:val="center"/>');
    expect(xml.indexOf('<w:shd')).toBeLessThan(xml.indexOf('<w:vAlign'));

    const cleared = join(outDir, 'cell-cleared.docx');
    const clearRes = await tool.execute(
      {
        file_path: styled,
        op: 'format_table_cell',
        path: '/body/tbl[1]/row[1]/cell[1]',
        props: { fill_color: 'none' },
        output_path: cleared,
      },
      { sessionId: 'sess-p17-cell-clear' } as never
    );
    expect(clearRes.status).toBe('success');
    const clearedXml = zipEntry(cleared, /^word\/document\.xml$/);
    expect(clearedXml).not.toContain('FFE699');
    expect(clearedXml).toContain('<w:vAlign w:val="center"/>');
  });

  it('docx format_table_cell 非法参数/格式失败；officecli 可用仍原生不调 runner', async () => {
    const source = createNativeDocx(
      '表格校验',
      '| A | B |\n|---|---|\n| 1 | 2 |',
      dir
    ).filePath;
    const pptx = createNativePptx('演示', '# 标题', dir).filePath;
    const tool = nativeTool();
    for (const [path, props] of [
      ['/body/tbl[1]/row[1]/cell[1]', {}],
      ['/body/tbl[1]/row[1]/cell[1]', { fill_color: 'yellow' }],
      ['/body/tbl[1]/row[1]/cell[1]', { vertical_alignment: 'middle' }],
      ['/body/tbl[1]/row[9]/cell[1]', { fill_color: '#FFE699' }],
      ['/body/p[1]', { fill_color: '#FFE699' }],
    ] as Array<[string, Record<string, unknown>]>) {
      const res = await tool.execute(
        {
          file_path: source,
          op: 'format_table_cell',
          path,
          props,
          output_path: join(outDir, `bad-${JSON.stringify(props)}.docx`),
        },
        { sessionId: 'sess-p17-bad-cell' } as never
      );
      expect(res.status).toBe('failure');
    }
    const badFormat = await tool.execute(
      {
        file_path: pptx,
        op: 'format_table_cell',
        path: '/body/tbl[1]/row[1]/cell[1]',
        props: { fill_color: '#FFE699' },
        output_path: join(outDir, 'bad.pptx'),
      },
      { sessionId: 'sess-p17-bad-format' } as never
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
        op: 'format_table_cell',
        path: '/body/tbl[1]/row[1]/cell[1]',
        props: { fill_color: '#FFE699' },
        output_path: join(outDir, 'native-cell.docx'),
      },
      { sessionId: 'sess-p17-native' } as never
    );
    expect(nativeRes.status).toBe('success');
    expect(runnerCalls).toBe(0);
  });

  it('pptx format_shape 设置形状位置与尺寸', async () => {
    const source = createNativePptx('位置演示', '# 标题', dir).filePath;
    const tool = nativeTool();
    const moved = join(outDir, 'shape-moved.pptx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: { x: 1, y: '2.5cm', width: 4, height: '3in' },
        output_path: moved,
      },
      { sessionId: 'sess-p17-shape' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(moved, /^ppt\/slides\/slide1\.xml$/);
    expect(xml).toMatch(/<a:off\b[^>]*x="914400"[^>]*y="900000"/);
    expect(xml).toMatch(/<a:ext\b[^>]*cx="3657600"[^>]*cy="2743200"/);
  });

  it('pptx format_shape 非法位置/尺寸/格式明确失败', async () => {
    const source = createNativePptx('位置校验', '# 标题', dir).filePath;
    const docx = createNativeDocx('文档', '# 标题', dir).filePath;
    const tool = nativeTool();
    for (const props of [
      { x: 'abc' },
      { y: 100 },
      { width: 0 },
      { height: -1 },
      { width: '0cm' },
    ]) {
      const res = await tool.execute(
        {
          file_path: source,
          op: 'format_shape',
          path: '/slide[1]/shape[1]',
          props,
          output_path: join(outDir, `bad-${JSON.stringify(props)}.pptx`),
        },
        { sessionId: 'sess-p17-bad-shape' } as never
      );
      expect(res.status).toBe('failure');
    }
    const badFormat = await tool.execute(
      {
        file_path: docx,
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: { x: 1 },
        output_path: join(outDir, 'bad.docx'),
      },
      { sessionId: 'sess-p17-bad-docx' } as never
    );
    expect(badFormat.status).toBe('failure');
  });
});
