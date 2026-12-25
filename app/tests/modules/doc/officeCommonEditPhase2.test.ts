/**
 * Office 常用编辑（二批）：文档属性 / docx 页面设置 / xlsx 工作表管理 / pptx 幻灯片管理
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

describe('office:edit 常用编辑（二批：属性/版式/工作表/幻灯片）', () => {
  let dir = '';
  let outDir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-common-edit-p2-'));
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

  it('set_metadata：docx/xlsx/pptx 更新文档属性并保留创建/修改时间', async () => {
    const tool = nativeTool();
    const sources = [
      ['docx', createNativeDocx('属性文档', '# 标题', dir).filePath],
      ['xlsx', createNativeXlsx('属性表', '| A |\n|---|\n| 1 |', dir).filePath],
      ['pptx', createNativePptx('属性演示', '# 标题', dir).filePath],
    ] as const;
    for (const [format, source] of sources) {
      const outputPath = join(outDir, `meta.${format}`);
      const result = await tool.execute(
        {
          file_path: source,
          op: 'set_metadata',
          props: {
            title: '新标题 & 报告',
            author: 'Liri',
            subject: '主题',
            keywords: ['季度', '报告'],
            description: '描述文本',
            category: '分类A',
          },
          output_path: outputPath,
        },
        { sessionId: `sess-meta-${format}` } as never
      );
      expect(result.status).toBe('success');
      const zip = ZipArchive.open(readFileSync(outputPath));
      const core = zip.readText('docProps/core.xml');
      expect(core).toContain('<dc:title>新标题 &amp; 报告</dc:title>');
      expect(core).toContain('<dc:creator>Liri</dc:creator>');
      expect(core).toContain('<dc:subject>主题</dc:subject>');
      expect(core).toContain('<cp:keywords>季度, 报告</cp:keywords>');
      expect(core).toContain('<dc:description>描述文本</dc:description>');
      expect(core).toContain('<cp:category>分类A</cp:category>');
      expect(core).toContain('<dcterms:created');
      expect(core).toContain('<dcterms:modified');
    }

    const noProps = await tool.execute(
      {
        file_path: sources[0][1],
        op: 'set_metadata',
        props: {},
        output_path: join(outDir, 'meta-empty.docx'),
      },
      { sessionId: 'sess-meta-empty' } as never
    );
    expect(noProps.status).toBe('failure');
    expect(String(noProps.errorOutput)).toContain('set_metadata');
  }, 30000);

  it('page_setup：docx 设置纸张/方向/页边距，支持后续切换回纵向', async () => {
    const source = createNativeDocx('版式文档', '# 正文', dir).filePath;
    const tool = nativeTool();
    const landscapeOut = join(outDir, 'landscape.docx');
    const landscape = await tool.execute(
      {
        file_path: source,
        op: 'page_setup',
        props: {
          paper_size: 'A4',
          orientation: 'landscape',
          margin_top: 2.5,
          margin_left: 1.5,
        },
        output_path: landscapeOut,
      },
      { sessionId: 'sess-page-landscape' } as never
    );
    expect(landscape.status).toBe('success');
    const landscapeXml = ZipArchive.open(readFileSync(landscapeOut)).readText(
      'word/document.xml'
    );
    expect(landscapeXml).toContain(
      '<w:pgSz w:w="16838" w:h="11906" w:orient="landscape"/>'
    );
    const marMatch = /<w:pgMar\b[^>]*\/>/.exec(landscapeXml);
    expect(marMatch?.[0]).toContain('w:top="1417"');
    expect(marMatch?.[0]).toContain('w:left="850"');
    expect(marMatch?.[0]).toContain('w:right="1440"');
    expect(marMatch?.[0]).toContain('w:bottom="1440"');
    expect(marMatch?.[0]).toContain('w:header="720"');

    const portraitOut = join(outDir, 'portrait.docx');
    const portrait = await tool.execute(
      {
        file_path: landscapeOut,
        op: 'page_setup',
        props: { paper_size: 'Letter', orientation: 'portrait' },
        output_path: portraitOut,
      },
      { sessionId: 'sess-page-portrait' } as never
    );
    expect(portrait.status).toBe('success');
    const portraitXml = ZipArchive.open(readFileSync(portraitOut)).readText(
      'word/document.xml'
    );
    expect(portraitXml).toContain('<w:pgSz w:w="12240" w:h="15840"/>');
    expect(portraitXml).not.toContain('w:orient="landscape"');

    const badPaper = await tool.execute(
      {
        file_path: source,
        op: 'page_setup',
        props: { paper_size: 'B5' },
        output_path: join(outDir, 'bad-paper.docx'),
      },
      { sessionId: 'sess-page-bad' } as never
    );
    expect(badPaper.status).toBe('failure');
    expect(String(badPaper.errorOutput)).toContain('paper_size');

    const negativeMargin = await tool.execute(
      {
        file_path: source,
        op: 'page_setup',
        props: { margin_top: -1 },
        output_path: join(outDir, 'bad-margin.docx'),
      },
      { sessionId: 'sess-page-margin' } as never
    );
    expect(negativeMargin.status).toBe('failure');
    expect(String(negativeMargin.errorOutput)).toContain('margin_top');

    const wrongFormat = await tool.execute(
      {
        file_path: createNativeXlsx('表', '| A |\n|---|\n| 1 |', dir).filePath,
        op: 'page_setup',
        props: { paper_size: 'A4' },
        output_path: join(outDir, 'bad-format.xlsx'),
      },
      { sessionId: 'sess-page-format' } as never
    );
    expect(wrongFormat.status).toBe('failure');
    expect(String(wrongFormat.errorOutput)).toContain('仅支持 docx');
  }, 30000);

  it('xlsx：add_sheet / rename_sheet / delete_sheet 全链路与校验', async () => {
    const source = createNativeXlsx(
      '数据',
      '| 项目 | 数值 |\n|---|---|\n| A | 1 |',
      dir
    ).filePath;
    const tool = nativeTool();
    const addedOut = join(outDir, 'added.xlsx');
    const added = await tool.execute(
      {
        file_path: source,
        op: 'add_sheet',
        props: { name: '汇总' },
        output_path: addedOut,
      },
      { sessionId: 'sess-sheet-add' } as never
    );
    expect(added.status).toBe('success');
    const wb1 = XLSX.read(readFileSync(addedOut), { type: 'buffer' });
    expect(wb1.SheetNames).toEqual(['数据', '汇总']);

    const renamedOut = join(outDir, 'renamed.xlsx');
    const renamed = await tool.execute(
      {
        file_path: addedOut,
        op: 'rename_sheet',
        props: { old_name: '汇总', new_name: '统计' },
        output_path: renamedOut,
      },
      { sessionId: 'sess-sheet-rename' } as never
    );
    expect(renamed.status).toBe('success');
    const wb2 = XLSX.read(readFileSync(renamedOut), { type: 'buffer' });
    expect(wb2.SheetNames).toEqual(['数据', '统计']);

    const deletedOut = join(outDir, 'deleted.xlsx');
    const deleted = await tool.execute(
      {
        file_path: renamedOut,
        op: 'delete_sheet',
        props: { name: '数据' },
        output_path: deletedOut,
      },
      { sessionId: 'sess-sheet-delete' } as never
    );
    expect(deleted.status).toBe('success');
    const wb3 = XLSX.read(readFileSync(deletedOut), { type: 'buffer' });
    expect(wb3.SheetNames).toEqual(['统计']);

    const deleteLast = await tool.execute(
      {
        file_path: deletedOut,
        op: 'delete_sheet',
        props: { name: '统计' },
        output_path: join(outDir, 'delete-last.xlsx'),
      },
      { sessionId: 'sess-sheet-last' } as never
    );
    expect(deleteLast.status).toBe('failure');
    expect(String(deleteLast.errorOutput)).toContain('最后一张工作表');

    const duplicate = await tool.execute(
      {
        file_path: addedOut,
        op: 'add_sheet',
        props: { name: '汇总' },
        output_path: join(outDir, 'dup.xlsx'),
      },
      { sessionId: 'sess-sheet-dup' } as never
    );
    expect(duplicate.status).toBe('failure');
    expect(String(duplicate.errorOutput)).toContain('已存在');

    const invalidName = await tool.execute(
      {
        file_path: source,
        op: 'add_sheet',
        props: { name: 'a/b' },
        output_path: join(outDir, 'invalid.xlsx'),
      },
      { sessionId: 'sess-sheet-invalid' } as never
    );
    expect(invalidName.status).toBe('failure');
    expect(String(invalidName.errorOutput)).toContain('工作表名称');

    const missingSheet = await tool.execute(
      {
        file_path: source,
        op: 'rename_sheet',
        props: { old_name: '不存在', new_name: '新名' },
        output_path: join(outDir, 'missing.xlsx'),
      },
      { sessionId: 'sess-sheet-missing' } as never
    );
    expect(missingSheet.status).toBe('failure');
    expect(String(missingSheet.errorOutput)).toContain('找不到工作表');
  }, 30000);

  it('pptx：slide_delete / slide_reorder 与顺序校验', async () => {
    const source = createNativePptx(
      '演示',
      '# 第一页\n- 一\n\n---\n\n# 第二页\n- 二\n\n---\n\n# 第三页\n- 三',
      dir
    ).filePath;
    const sourcePresentation = ZipArchive.open(readFileSync(source)).readText(
      'ppt/presentation.xml'
    );
    const sourceRids = [
      ...sourcePresentation.matchAll(/<p:sldId\b[^>]*r:id="([^"]+)"/g),
    ].map((match) => match[1]);
    expect(sourceRids).toHaveLength(3);
    const tool = nativeTool();

    const deletedOut = join(outDir, 'slide-deleted.pptx');
    const deleted = await tool.execute(
      {
        file_path: source,
        op: 'slide_delete',
        props: { index: 2 },
        output_path: deletedOut,
      },
      { sessionId: 'sess-slide-delete' } as never
    );
    expect(deleted.status).toBe('success');
    const deletedPresentation = ZipArchive.open(
      readFileSync(deletedOut)
    ).readText('ppt/presentation.xml');
    expect([...deletedPresentation.matchAll(/<p:sldId\b/g)].length).toBe(2);
    const deletedText = (await extractDocument(deletedOut)).text;
    expect(deletedText).toContain('第一页');
    expect(deletedText).toContain('第三页');
    expect(deletedText).not.toContain('第二页');

    const reorderedOut = join(outDir, 'slide-reordered.pptx');
    const reordered = await tool.execute(
      {
        file_path: source,
        op: 'slide_reorder',
        props: { order: [3, 1, 2] },
        output_path: reorderedOut,
      },
      { sessionId: 'sess-slide-reorder' } as never
    );
    expect(reordered.status).toBe('success');
    const reorderedPresentation = ZipArchive.open(
      readFileSync(reorderedOut)
    ).readText('ppt/presentation.xml');
    const reorderedRids = [
      ...reorderedPresentation.matchAll(/<p:sldId\b[^>]*r:id="([^"]+)"/g),
    ].map((match) => match[1]);
    expect(reorderedRids).toEqual([
      sourceRids[2],
      sourceRids[0],
      sourceRids[1],
    ]);

    const badOrder = await tool.execute(
      {
        file_path: source,
        op: 'slide_reorder',
        props: { order: [1, 1, 2] },
        output_path: join(outDir, 'bad-order.pptx'),
      },
      { sessionId: 'sess-slide-bad-order' } as never
    );
    expect(badOrder.status).toBe('failure');
    expect(String(badOrder.errorOutput)).toContain('重复');

    const badIndex = await tool.execute(
      {
        file_path: source,
        op: 'slide_delete',
        props: { index: 9 },
        output_path: join(outDir, 'bad-index.pptx'),
      },
      { sessionId: 'sess-slide-bad-index' } as never
    );
    expect(badIndex.status).toBe('failure');
    expect(String(badIndex.errorOutput)).toContain('越界');

    const single = createNativePptx('单页', '# 只有一页', dir).filePath;
    const deleteLast = await tool.execute(
      {
        file_path: single,
        op: 'slide_delete',
        props: { index: 1 },
        output_path: join(outDir, 'last-slide.pptx'),
      },
      { sessionId: 'sess-slide-last' } as never
    );
    expect(deleteLast.status).toBe('failure');
    expect(String(deleteLast.errorOutput)).toContain('最后一张幻灯片');
  }, 30000);

  it('native-only：officecli 可用时仍走原生实现，不调用 runner', async () => {
    const source = createNativeDocx('原生版式', '# 标题', dir).filePath;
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
        op: 'page_setup',
        props: { paper_size: 'A4', orientation: 'landscape' },
        output_path: join(outDir, 'native-page-setup.docx'),
      },
      { sessionId: 'sess-page-native' } as never
    );
    expect(result.status).toBe('success');
    expect(runnerCalls).toBe(0);
    expect((result.data as { fallback?: string }).fallback).toBe(
      'native-ooxml'
    );
  }, 30000);
});
