/**
 * Office 常用编辑（原生 OOXML 回退）：
 * - docx add/remove 段落 + 混合 batch
 * - xlsx 新建单元格/行、删除单元格
 * - pptx 添加文本框、删除形状
 * - find_replace（docx/xlsx/pptx；officecli 可用时也走原生实现）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as XLSX from 'xlsx';
import { createOfficeEditTool } from '@openliri/office/doc/edit/OfficeEditTool';
import { extractDocument } from '@openliri/infra/media/doc/documentReadService';
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import {
  createNativeDocx,
  createNativePptx,
  createNativeXlsx,
} from '@openliri/tool-office';

describe('office:edit 常用编辑（原生 OOXML 回退）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-'));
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

  it('docx：add 追加段落 / remove 删除段落 / batch 混合 set+add+remove', async () => {
    const source = createNativeDocx(
      '常用编辑',
      '# 标题\n\n原始正文',
      dir
    ).filePath;
    const tool = nativeTool();

    const added = await tool.execute(
      {
        file_path: source,
        op: 'add',
        parent: '/body',
        type: 'p',
        props: { text: '追加段落' },
        output_path: join(outDir, 'add.docx'),
      },
      { sessionId: 'sess-add-docx' } as never
    );
    expect(added.status).toBe('success');
    const addedText = await extractDocument(join(outDir, 'add.docx'));
    expect(addedText.markdown ?? addedText.text).toContain('追加段落');
    expect(addedText.markdown ?? addedText.text).toContain('原始正文');

    const removed = await tool.execute(
      {
        file_path: source,
        op: 'remove',
        path: '/body/p[2]',
        output_path: join(outDir, 'remove.docx'),
      },
      { sessionId: 'sess-remove-docx' } as never
    );
    expect(removed.status).toBe('success');
    const removedText = await extractDocument(join(outDir, 'remove.docx'));
    expect(removedText.markdown ?? removedText.text).toContain('标题');
    expect(removedText.markdown ?? removedText.text).not.toContain('原始正文');

    const batch = await tool.execute(
      {
        file_path: source,
        op: 'batch',
        commands: [
          { command: 'set', path: '/body/p[1]', props: { text: '新标题' } },
          {
            command: 'add',
            parent: '/body',
            type: 'p',
            props: { text: '批量追加' },
          },
          { command: 'remove', path: '/body/p[2]' },
        ],
        output_path: join(outDir, 'batch-mixed.docx'),
      },
      { sessionId: 'sess-batch-mixed' } as never
    );
    expect(batch.status).toBe('success');
    const batchText = await extractDocument(join(outDir, 'batch-mixed.docx'));
    const text = batchText.markdown ?? batchText.text;
    expect(text).toContain('新标题');
    expect(text).toContain('批量追加');
    expect(text).not.toContain('原始正文');
  }, 30000);

  it('xlsx：set 新建单元格/行，remove 删除单元格', async () => {
    const source = createNativeXlsx(
      '数据编辑',
      '| 项目 | 数值 |\n|---|---|\n| A | 1 |',
      dir
    ).filePath;
    const tool = nativeTool();

    const newCell = await tool.execute(
      {
        file_path: source,
        op: 'set',
        path: '/数据编辑/C1',
        props: { value: 42 },
        output_path: join(outDir, 'new-cell.xlsx'),
      },
      { sessionId: 'sess-xlsx-new-cell' } as never
    );
    expect(newCell.status).toBe('success');
    const wb1 = XLSX.read(readFileSync(join(outDir, 'new-cell.xlsx')), {
      type: 'buffer',
    });
    const sheet1 = wb1.Sheets[wb1.SheetNames[0]!]!;
    expect(sheet1['C1']?.v).toBe(42);
    expect(sheet1['B2']?.v).toBe(1);

    const newRow = await tool.execute(
      {
        file_path: source,
        op: 'set',
        path: '/数据编辑/A5',
        props: { text: '新增行' },
        output_path: join(outDir, 'new-row.xlsx'),
      },
      { sessionId: 'sess-xlsx-new-row' } as never
    );
    expect(newRow.status).toBe('success');
    const wb2 = XLSX.read(readFileSync(join(outDir, 'new-row.xlsx')), {
      type: 'buffer',
    });
    const sheet2 = wb2.Sheets[wb2.SheetNames[0]!]!;
    expect(sheet2['A5']?.v).toBe('新增行');

    const removed = await tool.execute(
      {
        file_path: source,
        op: 'remove',
        path: '/数据编辑/B2',
        output_path: join(outDir, 'remove-cell.xlsx'),
      },
      { sessionId: 'sess-xlsx-remove-cell' } as never
    );
    expect(removed.status).toBe('success');
    const wb3 = XLSX.read(readFileSync(join(outDir, 'remove-cell.xlsx')), {
      type: 'buffer',
    });
    const sheet3 = wb3.Sheets[wb3.SheetNames[0]!]!;
    expect(sheet3['B2']).toBeUndefined();
    expect(sheet3['A2']?.v).toBe('A');
  }, 30000);

  it('pptx：add 文本框 / remove 形状', async () => {
    const source = createNativePptx(
      '演示编辑',
      '# 第一页\n- 要点',
      dir
    ).filePath;
    const tool = nativeTool();

    const added = await tool.execute(
      {
        file_path: source,
        op: 'add',
        parent: '/slide[1]',
        type: 'textbox',
        props: { text: '备注文本框', x: 1, y: 3, width: 8, height: 1 },
        output_path: join(outDir, 'textbox.pptx'),
      },
      { sessionId: 'sess-pptx-add' } as never
    );
    expect(added.status).toBe('success');
    const addedZip = ZipArchive.open(
      readFileSync(join(outDir, 'textbox.pptx'))
    );
    expect(addedZip.readText('ppt/slides/slide1.xml')).toContain('备注文本框');

    const removed = await tool.execute(
      {
        file_path: source,
        op: 'remove',
        path: '/slide[1]/shape[1]',
        output_path: join(outDir, 'shape-removed.pptx'),
      },
      { sessionId: 'sess-pptx-remove' } as never
    );
    expect(removed.status).toBe('success');
    const removedZip = ZipArchive.open(
      readFileSync(join(outDir, 'shape-removed.pptx'))
    );
    const slideXml = removedZip.readText('ppt/slides/slide1.xml');
    expect(slideXml).not.toContain('第一页');
    expect(slideXml).toContain('要点');
  }, 30000);

  it('find_replace：docx / xlsx / pptx 文本替换；未匹配失败且不落盘', async () => {
    const tool = nativeTool();

    const docxSource = createNativeDocx(
      '替换文档',
      '# 标题\n\n原始正文',
      dir
    ).filePath;
    const docxResult = await tool.execute(
      {
        file_path: docxSource,
        op: 'find_replace',
        props: { find: '原始正文', replace: '替换正文' },
        output_path: join(outDir, 'replace.docx'),
      },
      { sessionId: 'sess-replace-docx' } as never
    );
    expect(docxResult.status).toBe('success');
    const docxText = await extractDocument(join(outDir, 'replace.docx'));
    expect(docxText.markdown ?? docxText.text).toContain('替换正文');
    expect(docxText.markdown ?? docxText.text).not.toContain('原始正文');

    const xlsxSource = createNativeXlsx(
      '替换表',
      '| 项目 | 数值 |\n|---|---|\n| A | 旧值 |',
      dir
    ).filePath;
    const xlsxResult = await tool.execute(
      {
        file_path: xlsxSource,
        op: 'find_replace',
        props: { find: '旧值', replace: '新值' },
        output_path: join(outDir, 'replace.xlsx'),
      },
      { sessionId: 'sess-replace-xlsx' } as never
    );
    expect(xlsxResult.status).toBe('success');
    const wb = XLSX.read(readFileSync(join(outDir, 'replace.xlsx')), {
      type: 'buffer',
    });
    const sheet = wb.Sheets[wb.SheetNames[0]!]!;
    expect(sheet['B2']?.v).toBe('新值');

    const pptxSource = createNativePptx(
      '替换演示',
      '# 第一页\n- 要点',
      dir
    ).filePath;
    const pptxResult = await tool.execute(
      {
        file_path: pptxSource,
        op: 'find_replace',
        props: { find: '要点', replace: '新要点' },
        output_path: join(outDir, 'replace.pptx'),
      },
      { sessionId: 'sess-replace-pptx' } as never
    );
    expect(pptxResult.status).toBe('success');
    const pptxZip = ZipArchive.open(readFileSync(join(outDir, 'replace.pptx')));
    const slideXml = pptxZip.readText('ppt/slides/slide1.xml');
    expect(slideXml).toContain('新要点');
    expect(slideXml).not.toContain('>要点<');

    const noMatchPath = join(outDir, 'no-match.docx');
    const noMatch = await tool.execute(
      {
        file_path: docxSource,
        op: 'find_replace',
        props: { find: '不存在的文本', replace: 'x' },
        output_path: noMatchPath,
      },
      { sessionId: 'sess-replace-none' } as never
    );
    expect(noMatch.status).toBe('failure');
    expect((noMatch.data as { failureKind: string }).failureKind).toBe(
      'tool_error'
    );
    expect(String(noMatch.errorOutput)).toContain('未找到要替换的文本');
    expect(existsSync(noMatchPath)).toBe(false);
  }, 30000);

  it('find_replace：officecli 可用时仍走原生实现，不调用 runner', async () => {
    const source = createNativeDocx(
      '原生替换',
      '# 标题\n\n旧文本',
      dir
    ).filePath;
    let runnerCalls = 0;
    const tool = createOfficeEditTool({
      isAvailable: async () => true,
      runner: async () => {
        runnerCalls += 1;
        return { ok: false, error: '不应调用 officecli' };
      },
      resolveOutputDir: () => outDir,
    });
    const result = await tool.execute(
      {
        file_path: source,
        op: 'find_replace',
        props: { find: '旧文本', replace: '新文本' },
        output_path: join(outDir, 'native-replace.docx'),
      },
      { sessionId: 'sess-replace-native' } as never
    );
    expect(result.status).toBe('success');
    expect(runnerCalls).toBe(0);
    const data = result.data as { fallback?: string };
    expect(data.fallback).toBe('native-ooxml');
    const extracted = await extractDocument(
      join(outDir, 'native-replace.docx')
    );
    expect(extracted.markdown ?? extracted.text).toContain('新文本');
  }, 30000);
});
