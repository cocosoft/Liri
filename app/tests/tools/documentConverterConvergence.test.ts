/**
 * 旧 Docx/Pptx/PdfConverter 收敛回归（2026-12-19，Phase 1 OFF-17）。
 *
 * 旧转换器现在统一委托 infra 抽取器：验证表格/备注/分页等能力与统一读取一致。
 */
import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNativeDocx, PDFTool } from '@openliri/tool-office';
import { DocxConverter } from '@openliri/tool-office/converter/converters/DocxConverter';
import { PptxConverter } from '@openliri/tool-office/converter/converters/PptxConverter';
import { PdfConverter } from '@openliri/tool-office/converter/converters/PdfConverter';
import { buildZip } from '../fixtures/zipBuilder';

describe('旧 Docx/Pptx/PdfConverter 收敛到 infra 抽取实现', () => {
  let dir = '';
  const prevHome = process.env.LIRI_HOME;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'converter-converge-'));
    process.env.LIRI_HOME = dir;
  });

  afterAll(() => {
    if (prevHome === undefined) delete process.env.LIRI_HOME;
    else process.env.LIRI_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  });

  it('DocxConverter 复用统一 DocxExtractor：保留表格与文本', async () => {
    const created = createNativeDocx(
      '报告',
      '# 标题\n\n正文段落\n\n| A | B |\n|---|---|\n| 1 | 2 |',
      dir
    );
    const buffer = readFileSync(created.filePath);
    const result = await new DocxConverter().convert({
      fileInfo: {
        path: created.filePath,
        extension: '.docx',
        mimeType:
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        size: buffer.length,
      },
      content: buffer,
    });
    expect(result.markdown).toContain('标题');
    expect(result.markdown).toContain('正文段落');
    // 表头在 docx 内为粗体，统一 htmlToMarkdown 还原为 ** 标记
    expect(result.markdown).toContain('| **A** | **B** |');
    expect(result.markdown).toContain('| 1 | 2 |');
  });

  it('PptxConverter 复用统一 PptxExtractor：放映序 + 演讲者备注', async () => {
    const pptx = buildZip([
      {
        name: 'ppt/presentation.xml',
        data: Buffer.from(
          '<p:presentation><p:sldIdLst>' +
            '<p:sldId id="256" r:id="rId2"/>' +
            '<p:sldId id="257" r:id="rId1"/>' +
            '</p:sldIdLst></p:presentation>'
        ),
      },
      {
        name: 'ppt/_rels/presentation.xml.rels',
        data: Buffer.from(
          '<Relationships>' +
            '<Relationship Id="rId1" Target="slides/slide1.xml"/>' +
            '<Relationship Id="rId2" Target="slides/slide2.xml"/>' +
            '</Relationships>'
        ),
      },
      {
        name: 'ppt/slides/slide1.xml',
        data: Buffer.from(
          '<p:sld><a:p><a:r><a:t>第一张</a:t></a:r></a:p></p:sld>'
        ),
      },
      {
        name: 'ppt/slides/slide2.xml',
        data: Buffer.from(
          '<p:sld><a:p><a:r><a:t>第二张</a:t></a:r></a:p></p:sld>'
        ),
      },
      {
        name: 'ppt/slides/_rels/slide2.xml.rels',
        data: Buffer.from(
          '<Relationships>' +
            '<Relationship Id="rId2" Target="../notesSlides/notesSlide2.xml"/>' +
            '</Relationships>'
        ),
      },
      {
        name: 'ppt/notesSlides/notesSlide2.xml',
        data: Buffer.from(
          '<p:notes><a:p><a:r><a:t>第二张讲稿</a:t></a:r></a:p></p:notes>'
        ),
      },
    ]);
    const result = await new PptxConverter().convert({
      fileInfo: {
        path: 'deck.pptx',
        extension: '.pptx',
        mimeType:
          'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        size: pptx.length,
      },
      content: pptx,
    });
    // 放映序：slide2 先于 slide1；备注保留
    expect(result.markdown.indexOf('第二张')).toBeLessThan(
      result.markdown.indexOf('第一张')
    );
    expect(result.markdown).toContain('【备注】');
    expect(result.markdown).toContain('第二张讲稿');
  });

  it('PdfConverter 复用统一 PdfDocumentExtractor：输出 pages 与正文', async () => {
    const pdfTool = new PDFTool();
    const generated = await pdfTool.execute(
      {
        action: 'generate',
        title: 'Converter PDF',
        content: 'Hello PDF converter convergence',
        filename: 'converter.pdf',
      },
      {} as never
    );
    expect(generated.success).toBe(true);
    const filePath = (generated.data as { filePath: string }).filePath;
    const buffer = readFileSync(filePath);

    const result = await new PdfConverter().convert({
      fileInfo: {
        path: filePath,
        extension: '.pdf',
        mimeType: 'application/pdf',
        size: buffer.length,
      },
      content: buffer,
    });
    expect(Array.isArray(result.pages)).toBe(true);
    expect(result.pages).toHaveLength(1);
    expect(result.markdown).toContain('Hello PDF converter convergence');
  });
});
