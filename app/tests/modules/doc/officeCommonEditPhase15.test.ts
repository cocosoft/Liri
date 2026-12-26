/**
 * Office 常用编辑（十五批）：xlsx clear_range 区域清空
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import XLSX from 'xlsx';
import { createOfficeEditTool } from '@openliri/office/doc/edit/OfficeEditTool';
import { rewriteZipEntry } from '@openliri/office/doc/edit/ooxmlXml';
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { createNativeDocx, createNativeXlsx } from '@openliri/tool-office';

function sheetXmlOf(file: string): { path: string; xml: string } {
  const zip = ZipArchive.open(readFileSync(file));
  const path = zip
    .names()
    .find((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))!;
  return { path, xml: zip.readText(path) };
}

describe('office:edit 常用编辑（十五批：xlsx clear_range）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-p15-'));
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

  it('清空区域内值与公式并保留样式', async () => {
    const source = createNativeXlsx(
      '表',
      '| A | B |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const formulaOut = join(outDir, 'with-formula.xlsx');
    const formulaRes = await tool.execute(
      {
        file_path: source,
        op: 'set_formula',
        path: '/表/B2',
        props: { formula: '=SUM(A1:A2)' },
        output_path: formulaOut,
      },
      { sessionId: 'sess-p15-formula' } as never
    );
    expect(formulaRes.status).toBe('success');

    const styledOut = join(outDir, 'styled.xlsx');
    const styleRes = await tool.execute(
      {
        file_path: formulaOut,
        op: 'format_cells',
        props: { range: 'A1:B2', bold: true, fill_color: '#FFE699' },
        output_path: styledOut,
      },
      { sessionId: 'sess-p15-style' } as never
    );
    expect(styleRes.status).toBe('success');

    const clearedOut = join(outDir, 'cleared.xlsx');
    const res = await tool.execute(
      {
        file_path: styledOut,
        op: 'clear_range',
        props: { range: 'A1:B2' },
        output_path: clearedOut,
      },
      { sessionId: 'sess-p15-clear' } as never
    );
    expect(res.status).toBe('success');
    expect(String(res.output)).toContain('4 个单元格内容');
    expect(String(res.output)).toContain('保留样式');
    expect(String(res.output)).toContain('清空 1 个公式');

    const clearedXml = sheetXmlOf(clearedOut).xml;
    expect(clearedXml).not.toContain('<f');
    expect(clearedXml).toMatch(/<c r="A1"[^>]*\bs="[1-9]\d*"/);
    const wb = XLSX.read(readFileSync(clearedOut), { type: 'buffer' });
    expect(wb.Sheets['表']?.['A1']?.v).toBeUndefined();
    expect(wb.Sheets['表']?.['B2']?.v).toBeUndefined();
  });

  it('目标区域含共享公式时拒绝且不写盘', async () => {
    const source = createNativeXlsx(
      '表',
      '| A | B |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |',
      dir
    ).filePath;
    const { path, xml } = sheetXmlOf(source);
    const withShared = xml.replace(
      /<c r="B2"[^>]*\/>|<c r="B2"[^>]*>[\s\S]*?<\/c>/,
      '<c r="B2" t="str"><f t="shared" ref="B2:B3" si="0">A2+1</f><v></v></c>'
    );
    expect(withShared).not.toBe(xml);
    const sharedSource = join(dir, 'shared.xlsx');
    const rewritten = rewriteZipEntry(
      readFileSync(source),
      path,
      Buffer.from(withShared, 'utf8')
    );
    writeFileSync(sharedSource, rewritten);

    const tool = nativeTool();
    const out = join(outDir, 'shared-cleared.xlsx');
    const res = await tool.execute(
      {
        file_path: sharedSource,
        op: 'clear_range',
        props: { range: 'B2' },
        output_path: out,
      },
      { sessionId: 'sess-p15-shared' } as never
    );
    expect(res.status).toBe('failure');
    expect(String(res.errorOutput)).toContain('共享公式');
  });

  it('非法 range / 工作表 / 格式明确失败', async () => {
    const source = createNativeXlsx('表', '| A |\n|---|\n| 1 |', dir).filePath;
    const tool = nativeTool();
    for (const badProps of [{}, { range: 'A1:B' }, { range: '0:1' }]) {
      const res = await tool.execute(
        {
          file_path: source,
          op: 'clear_range',
          props: badProps,
          output_path: join(outDir, `bad-${JSON.stringify(badProps)}.xlsx`),
        },
        { sessionId: 'sess-p15-bad' } as never
      );
      expect(res.status).toBe('failure');
    }
    const missingSheet = await tool.execute(
      {
        file_path: source,
        op: 'clear_range',
        props: { range: 'A1', sheet: '不存在' },
        output_path: join(outDir, 'missing-sheet.xlsx'),
      },
      { sessionId: 'sess-p15-sheet' } as never
    );
    expect(missingSheet.status).toBe('failure');

    const docx = createNativeDocx('文档', '# 标题', dir).filePath;
    const badFormat = await tool.execute(
      {
        file_path: docx,
        op: 'clear_range',
        props: { range: 'A1' },
        output_path: join(outDir, 'bad.docx'),
      },
      { sessionId: 'sess-p15-docx' } as never
    );
    expect(badFormat.status).toBe('failure');
    expect(String(badFormat.errorOutput)).toContain('clear_range 仅支持 xlsx');
  });

  it('officecli 可用时仍走原生实现且不调用 runner', async () => {
    const source = createNativeXlsx('表', '| A |\n|---|\n| 1 |', dir).filePath;
    let runnerCalls = 0;
    const tool = createOfficeEditTool({
      isAvailable: async () => true,
      resolveOutputDir: () => outDir,
      runner: async () => {
        runnerCalls += 1;
        return { ok: true, stdout: '' };
      },
    });
    const out = join(outDir, 'native-clear.xlsx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'clear_range',
        props: { range: 'A1' },
        output_path: out,
      },
      { sessionId: 'sess-p15-native' } as never
    );
    expect(res.status).toBe('success');
    expect(runnerCalls).toBe(0);
    expect((res.data as Record<string, unknown> | undefined)?.fallback).toBe(
      'native-ooxml'
    );
  });
});
