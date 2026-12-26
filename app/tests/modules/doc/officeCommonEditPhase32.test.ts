/**
 * Office 常用编辑（三十二批）：表格边框 + 隐藏公式 + 文本大小写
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

describe('office:edit 常用编辑（三十二批：表格边框/隐藏公式/文本大小写）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-p32-'));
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

  it('docx format_table 设置并清除表格边框', async () => {
    const source = createNativeDocx(
      '表格边框',
      '| A | B |\n|---|---|\n| 1 | 2 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const bordered = join(outDir, 'table-borders.docx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'format_table',
        path: '/body/tbl[1]',
        props: {
          border_style: 'single',
          border_color: '#4472C4',
          border_size: 1,
        },
        output_path: bordered,
      },
      { sessionId: 'sess-p32-border' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(bordered, /^word\/document\.xml$/);
    expect(xml.match(/<w:tblBorders>/g)?.length).toBe(1);
    for (const side of [
      'top',
      'left',
      'bottom',
      'right',
      'insideH',
      'insideV',
    ]) {
      expect(xml).toContain(
        `<w:${side} w:val="single" w:sz="8" w:space="0" w:color="4472C4"/>`
      );
    }

    const cleared = join(outDir, 'table-borders-cleared.docx');
    const clearRes = await tool.execute(
      {
        file_path: bordered,
        op: 'format_table',
        path: '/body/tbl[1]',
        props: { border_style: 'none' },
        output_path: cleared,
      },
      { sessionId: 'sess-p32-border-clear' } as never
    );
    expect(clearRes.status).toBe('success');
    const clearedXml = zipEntry(cleared, /^word\/document\.xml$/);
    expect(clearedXml.match(/<w:tblBorders>/g)?.length).toBe(1);
    expect(clearedXml).toContain('<w:insideH w:val="nil"/>');
    expect(clearedXml).not.toContain('w:color="4472C4"');
  });

  it('xlsx format_cells 设置隐藏公式并保留锁定状态', async () => {
    const source = createNativeXlsx(
      '公式表',
      '| A |\n|---|\n| 1 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const locked = join(outDir, 'cell-protection.xlsx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'format_cells',
        props: { range: 'A1', locked: true, formula_hidden: true },
        output_path: locked,
      },
      { sessionId: 'sess-p32-protect' } as never
    );
    expect(res.status).toBe('success');
    const styles = zipEntry(locked, /^xl\/styles\.xml$/);
    expect(styles).toContain('<protection locked="1" hidden="1"/>');

    const unlocked = join(outDir, 'cell-protection-updated.xlsx');
    const updateRes = await tool.execute(
      {
        file_path: locked,
        op: 'format_cells',
        props: { range: 'A1', formula_hidden: false },
        output_path: unlocked,
      },
      { sessionId: 'sess-p32-protect-update' } as never
    );
    expect(updateRes.status).toBe('success');
    const updatedStyles = zipEntry(unlocked, /^xl\/styles\.xml$/);
    expect(updatedStyles).toContain('<protection locked="1" hidden="0"/>');
  });

  it('pptx format_shape 设置文本大小写并恢复', async () => {
    const source = createNativePptx('大小写演示', '# 标题', dir).filePath;
    const tool = nativeTool();
    const upper = join(outDir, 'shape-upper.pptx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: { text_case: 'all' },
        output_path: upper,
      },
      { sessionId: 'sess-p32-case' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(upper, /^ppt\/slides\/slide1\.xml$/);
    expect(xml).toMatch(/<a:rPr\b[^>]*cap="all"/);

    const restored = join(outDir, 'shape-case-restored.pptx');
    const restoreRes = await tool.execute(
      {
        file_path: upper,
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: { text_case: 'none' },
        output_path: restored,
      },
      { sessionId: 'sess-p32-case-restore' } as never
    );
    expect(restoreRes.status).toBe('success');
    const restoredXml = zipEntry(restored, /^ppt\/slides\/slide1\.xml$/);
    expect(restoredXml).not.toContain('cap="all"');
  });

  it('新能力非法参数失败；officecli 可用仍原生不调 runner', async () => {
    const docx = createNativeDocx(
      '校验表格',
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
      { border_style: 'wavy' },
      { border_color: '#000000' },
      { border_size: 1 },
      { border_style: 'single', border_color: '#12' },
      { border_style: 'single', border_size: 0.1 },
      { border_style: 'single', border_size: 20 },
    ]) {
      const res = await tool.execute(
        {
          file_path: docx,
          op: 'format_table',
          path: '/body/tbl[1]',
          props,
          output_path: join(outDir, `bad-border-${JSON.stringify(props)}.docx`),
        },
        { sessionId: 'sess-p32-bad-border' } as never
      );
      expect(res.status).toBe('failure');
    }
    for (const props of [{ range: 'A1', formula_hidden: 'yes' }]) {
      const res = await tool.execute(
        {
          file_path: xlsx,
          op: 'format_cells',
          props,
          output_path: join(outDir, 'bad-protect.xlsx'),
        },
        { sessionId: 'sess-p32-bad-protect' } as never
      );
      expect(res.status).toBe('failure');
    }
    for (const props of [{ text_case: 'upper' }, { text_case: 1 }]) {
      const res = await tool.execute(
        {
          file_path: pptx,
          op: 'format_shape',
          path: '/slide[1]/shape[1]',
          props,
          output_path: join(outDir, `bad-case-${JSON.stringify(props)}.pptx`),
        },
        { sessionId: 'sess-p32-bad-case' } as never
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
        file_path: docx,
        op: 'format_table',
        path: '/body/tbl[1]',
        props: { border_style: 'single' },
        output_path: join(outDir, 'native-border.docx'),
      },
      { sessionId: 'sess-p32-native' } as never
    );
    expect(nativeRes.status).toBe('success');
    expect(runnerCalls).toBe(0);
  });
});
