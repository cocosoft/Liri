/**
 * Office 常用编辑（二十八批）：指定位置插入行列 + 单元格缩进/缩小填充 + 切换方向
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

function xlsxCellXf(stylesXml: string, sheetXml: string, ref: string): string {
  const cellOpen =
    new RegExp(`<c\\b[^>]*r="${ref}"[^>]*>`).exec(sheetXml)?.[0] ?? '';
  const styleIndex = Number(/\bs="(\d+)"/.exec(cellOpen)?.[1] ?? '0');
  const xfsInner =
    /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(stylesXml)?.[1] ?? '';
  const xfs = xfsInner.match(/<xf\b[^>]*\/>|<xf\b[^>]*>[\s\S]*?<\/xf>/g) ?? [];
  return xfs[styleIndex] ?? '';
}

describe('office:edit 常用编辑（二十八批：插入行列/缩进缩小填充/切换方向）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-p28-'));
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

  it('docx add row/column 支持按 index 在指定位置前插入', async () => {
    const source = createNativeDocx(
      '插入行列',
      '| A | B |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const sourceXml = zipEntry(source, /^word\/document\.xml$/);
    const rowsBefore = sourceXml.match(/<w:tr\b/g)?.length ?? 0;
    const colsBefore = sourceXml.match(/<w:gridCol\b/g)?.length ?? 0;

    const rowInserted = join(outDir, 'row-inserted.docx');
    const rowRes = await tool.execute(
      {
        file_path: source,
        op: 'add',
        parent: '/body/tbl[1]',
        type: 'row',
        props: { values: ['X', 'Y'], index: 2 },
        output_path: rowInserted,
      },
      { sessionId: 'sess-p28-row' } as never
    );
    expect(rowRes.status).toBe('success');
    const rowXml = zipEntry(rowInserted, /^word\/document\.xml$/);
    expect(rowXml.match(/<w:tr\b/g)?.length).toBe(rowsBefore + 1);
    expect(rowXml).toContain('>X<');
    expect(rowXml.indexOf('>X<')).toBeLessThan(rowXml.indexOf('>1<'));

    const colInserted = join(outDir, 'col-inserted.docx');
    const colRes = await tool.execute(
      {
        file_path: source,
        op: 'add',
        parent: '/body/tbl[1]',
        type: 'column',
        props: { values: ['H', 'c1', 'c2', 'c3'], index: 2 },
        output_path: colInserted,
      },
      { sessionId: 'sess-p28-col' } as never
    );
    expect(colRes.status).toBe('success');
    const colXml = zipEntry(colInserted, /^word\/document\.xml$/);
    expect(colXml.match(/<w:gridCol\b/g)?.length).toBe(colsBefore + 1);
    const firstRow = /<w:tr\b[^>]*>[\s\S]*?<\/w:tr>/.exec(colXml)?.[0] ?? '';
    expect(firstRow.indexOf('>A<')).toBeLessThan(firstRow.indexOf('>H<'));
    expect(firstRow.indexOf('>H<')).toBeLessThan(firstRow.indexOf('>B<'));
  });

  it('xlsx format_cells 设置并更新缩进与缩小字体填充', async () => {
    const source = createNativeXlsx(
      '对齐表',
      '| A |\n|---|\n| 1 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const styled = join(outDir, 'cell-indent.xlsx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'format_cells',
        props: { range: 'A1', indent: 2, shrink_to_fit: true },
        output_path: styled,
      },
      { sessionId: 'sess-p28-indent' } as never
    );
    expect(res.status).toBe('success');
    const firstXf = xlsxCellXf(
      zipEntry(styled, /^xl\/styles\.xml$/),
      zipEntry(styled, /^xl\/worksheets\/sheet1\.xml$/),
      'A1'
    );
    expect(firstXf).toContain('indent="2"');
    expect(firstXf).toContain('shrinkToFit="1"');
    expect(firstXf).toContain('applyAlignment="1"');

    const updated = join(outDir, 'cell-indent-updated.xlsx');
    const updateRes = await tool.execute(
      {
        file_path: styled,
        op: 'format_cells',
        props: { range: 'A1', indent: 0, shrink_to_fit: false },
        output_path: updated,
      },
      { sessionId: 'sess-p28-indent-update' } as never
    );
    expect(updateRes.status).toBe('success');
    const secondXf = xlsxCellXf(
      zipEntry(updated, /^xl\/styles\.xml$/),
      zipEntry(updated, /^xl\/worksheets\/sheet1\.xml$/),
      'A1'
    );
    expect(secondXf).toContain('indent="0"');
    expect(secondXf).not.toContain('shrinkToFit');
    expect(secondXf).toContain('applyAlignment="1"');
  });

  it('pptx slide_transition 支持 push/wipe 方向', async () => {
    const source = createNativePptx('切换演示', '# 标题', dir).filePath;
    const tool = nativeTool();
    const pushed = join(outDir, 'transition-push.pptx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'slide_transition',
        props: { index: 1, type: 'push', speed: 'med', direction: 'up' },
        output_path: pushed,
      },
      { sessionId: 'sess-p28-push' } as never
    );
    expect(res.status).toBe('success');
    const pushXml = zipEntry(pushed, /^ppt\/slides\/slide1\.xml$/);
    expect(pushXml).toContain(
      '<p:transition spd="med"><p:push dir="u"/></p:transition>'
    );

    const wiped = join(outDir, 'transition-wipe.pptx');
    const wipeRes = await tool.execute(
      {
        file_path: pushed,
        op: 'slide_transition',
        props: { index: 1, type: 'wipe', direction: 'left' },
        output_path: wiped,
      },
      { sessionId: 'sess-p28-wipe' } as never
    );
    expect(wipeRes.status).toBe('success');
    const wipeXml = zipEntry(wiped, /^ppt\/slides\/slide1\.xml$/);
    expect(wipeXml).toContain('<p:transition><p:wipe dir="l"/></p:transition>');
    expect(wipeXml).not.toContain('<p:push');

    const faded = join(outDir, 'transition-fade.pptx');
    const fadeRes = await tool.execute(
      {
        file_path: wiped,
        op: 'slide_transition',
        props: { index: 1, type: 'fade' },
        output_path: faded,
      },
      { sessionId: 'sess-p28-fade' } as never
    );
    expect(fadeRes.status).toBe('success');
    expect(zipEntry(faded, /^ppt\/slides\/slide1\.xml$/)).toContain(
      '<p:transition><p:fade/></p:transition>'
    );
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

    for (const [type, props] of [
      ['row', { values: ['X'], index: 0 }],
      ['row', { values: ['X'], index: 99 }],
      ['column', { values: ['X'], index: 0 }],
      ['column', { values: ['X'], index: 99 }],
      ['row', { values: ['X'], index: 'x' }],
      ['column', { values: ['X'], index: 1.5 }],
    ] as const) {
      const res = await tool.execute(
        {
          file_path: docx,
          op: 'add',
          parent: '/body/tbl[1]',
          type,
          props,
          output_path: join(
            outDir,
            `bad-insert-${type}-${JSON.stringify(props)}.docx`
          ),
        },
        { sessionId: 'sess-p28-bad-insert' } as never
      );
      expect(res.status).toBe('failure');
    }
    for (const props of [
      { range: 'A1', indent: -1 },
      { range: 'A1', indent: 251 },
      { range: 'A1', indent: 1.5 },
      { range: 'A1', shrink_to_fit: 'yes' },
    ]) {
      const res = await tool.execute(
        {
          file_path: xlsx,
          op: 'format_cells',
          props,
          output_path: join(outDir, `bad-align-${JSON.stringify(props)}.xlsx`),
        },
        { sessionId: 'sess-p28-bad-align' } as never
      );
      expect(res.status).toBe('failure');
    }
    for (const props of [
      { index: 1, type: 'push', direction: 'diagonal' },
      { index: 1, type: 'fade', direction: 'left' },
      { index: 1, type: 'none', direction: 'up' },
    ]) {
      const res = await tool.execute(
        {
          file_path: pptx,
          op: 'slide_transition',
          props,
          output_path: join(
            outDir,
            `bad-transition-${JSON.stringify(props)}.pptx`
          ),
        },
        { sessionId: 'sess-p28-bad-transition' } as never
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
        op: 'slide_transition',
        props: { index: 1, type: 'push', direction: 'right' },
        output_path: join(outDir, 'native-transition.pptx'),
      },
      { sessionId: 'sess-p28-native' } as never
    );
    expect(nativeRes.status).toBe('success');
    expect(runnerCalls).toBe(0);
  });
});
