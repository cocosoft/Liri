/**
 * Office 常用编辑（十八批）：删除线/高亮 + 形状旋转翻转 + 工作表标签色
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

describe('office:edit 常用编辑（十八批：删除线高亮/旋转翻转/标签色）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-p18-'));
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

  it('docx format_paragraph 设置/清除删除线与高亮色', async () => {
    const source = createNativeDocx('字符样式', '# 正文内容', dir).filePath;
    const tool = nativeTool();
    const styled = join(outDir, 'char-styled.docx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'format_paragraph',
        path: '/body/p[1]',
        props: { strike: true, highlight_color: '#FFE699' },
        output_path: styled,
      },
      { sessionId: 'sess-p18-char' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(styled, /^word\/document\.xml$/);
    expect(xml).toContain('<w:strike/>');
    expect(xml).toContain(
      '<w:shd w:val="clear" w:color="auto" w:fill="FFE699"/>'
    );

    const cleared = join(outDir, 'char-cleared.docx');
    const clearRes = await tool.execute(
      {
        file_path: styled,
        op: 'format_paragraph',
        path: '/body/p[1]',
        props: { strike: false, highlight_color: 'none' },
        output_path: cleared,
      },
      { sessionId: 'sess-p18-char-clear' } as never
    );
    expect(clearRes.status).toBe('success');
    const clearedXml = zipEntry(cleared, /^word\/document\.xml$/);
    expect(clearedXml).not.toContain('<w:strike/>');
    expect(clearedXml).not.toContain('FFE699');
  });

  it('pptx format_shape 设置/清除旋转与翻转', async () => {
    const source = createNativePptx('变换演示', '# 标题', dir).filePath;
    const tool = nativeTool();
    const rotated = join(outDir, 'shape-rotated.pptx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: { rotation: 90, flip_h: true, flip_v: true },
        output_path: rotated,
      },
      { sessionId: 'sess-p18-transform' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(rotated, /^ppt\/slides\/slide1\.xml$/);
    expect(xml).toMatch(/<a:xfrm\b[^>]*rot="5400000"/);
    expect(xml).toMatch(/<a:xfrm\b[^>]*flipH="1"/);
    expect(xml).toMatch(/<a:xfrm\b[^>]*flipV="1"/);

    const cleared = join(outDir, 'shape-flip-cleared.pptx');
    const clearRes = await tool.execute(
      {
        file_path: rotated,
        op: 'format_shape',
        path: '/slide[1]/shape[1]',
        props: { flip_h: false, flip_v: false },
        output_path: cleared,
      },
      { sessionId: 'sess-p18-flip-clear' } as never
    );
    expect(clearRes.status).toBe('success');
    const clearedXml = zipEntry(cleared, /^ppt\/slides\/slide1\.xml$/);
    expect(clearedXml).not.toMatch(/<a:xfrm\b[^>]*flipH=/);
    expect(clearedXml).not.toMatch(/<a:xfrm\b[^>]*flipV=/);
  });

  it('xlsx set_sheet_tab_color 设置/覆盖/清除标签颜色', async () => {
    const source = createNativeXlsx('表', '| A |\n|---|\n| 1 |', dir).filePath;
    const tool = nativeTool();
    const colored = join(outDir, 'tab-colored.xlsx');
    const res = await tool.execute(
      {
        file_path: source,
        op: 'set_sheet_tab_color',
        props: { sheet: '表', color: '#FFE699' },
        output_path: colored,
      },
      { sessionId: 'sess-p18-tab' } as never
    );
    expect(res.status).toBe('success');
    const xml = zipEntry(colored, /^xl\/worksheets\/sheet\d+\.xml$/);
    expect(xml).toContain('<tabColor rgb="FFFFE699"/>');

    const changed = join(outDir, 'tab-changed.xlsx');
    const changeRes = await tool.execute(
      {
        file_path: colored,
        op: 'set_sheet_tab_color',
        props: { color: '#00f' },
        output_path: changed,
      },
      { sessionId: 'sess-p18-tab-change' } as never
    );
    expect(changeRes.status).toBe('success');
    const changedXml = zipEntry(changed, /^xl\/worksheets\/sheet\d+\.xml$/);
    expect(changedXml).toContain('<tabColor rgb="FF0000FF"/>');
    expect(changedXml).not.toContain('FFFFE699');

    const cleared = join(outDir, 'tab-cleared.xlsx');
    const clearRes = await tool.execute(
      {
        file_path: changed,
        op: 'set_sheet_tab_color',
        props: { color: 'none' },
        output_path: cleared,
      },
      { sessionId: 'sess-p18-tab-clear' } as never
    );
    expect(clearRes.status).toBe('success');
    const clearedXml = zipEntry(cleared, /^xl\/worksheets\/sheet\d+\.xml$/);
    expect(clearedXml).not.toContain('<tabColor');
  });

  it('三项新参数非法时明确失败', async () => {
    const docx = createNativeDocx('文档', '# 正文', dir).filePath;
    const pptx = createNativePptx('演示', '# 标题', dir).filePath;
    const xlsx = createNativeXlsx('表', '| A |\n|---|\n| 1 |', dir).filePath;
    const tool = nativeTool();

    const badHighlight = await tool.execute(
      {
        file_path: docx,
        op: 'format_paragraph',
        path: '/body/p[1]',
        props: { highlight_color: 'yellow' },
        output_path: join(outDir, 'bad-highlight.docx'),
      },
      { sessionId: 'sess-p18-bad-char' } as never
    );
    expect(badHighlight.status).toBe('failure');

    for (const props of [{ rotation: 400 }, { flip_h: 'yes' }]) {
      const res = await tool.execute(
        {
          file_path: pptx,
          op: 'format_shape',
          path: '/slide[1]/shape[1]',
          props,
          output_path: join(outDir, `bad-${JSON.stringify(props)}.pptx`),
        },
        { sessionId: 'sess-p18-bad-shape' } as never
      );
      expect(res.status).toBe('failure');
    }

    for (const props of [
      { color: 'yellow' },
      { color: '#FFE699', sheet: '不存在' },
    ]) {
      const res = await tool.execute(
        {
          file_path: xlsx,
          op: 'set_sheet_tab_color',
          props,
          output_path: join(outDir, `bad-tab-${JSON.stringify(props)}.xlsx`),
        },
        { sessionId: 'sess-p18-bad-tab' } as never
      );
      expect(res.status).toBe('failure');
    }

    const badFormat = await tool.execute(
      {
        file_path: docx,
        op: 'set_sheet_tab_color',
        props: { color: '#FFE699' },
        output_path: join(outDir, 'bad-tab.docx'),
      },
      { sessionId: 'sess-p18-bad-format' } as never
    );
    expect(badFormat.status).toBe('failure');
  });

  it('set_sheet_tab_color 在 officecli 可用时仍走原生不调 runner', async () => {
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
    const res = await tool.execute(
      {
        file_path: source,
        op: 'set_sheet_tab_color',
        props: { color: '#FFE699' },
        output_path: join(outDir, 'native-tab.xlsx'),
      },
      { sessionId: 'sess-p18-native' } as never
    );
    expect(res.status).toBe('success');
    expect(runnerCalls).toBe(0);
  });
});
