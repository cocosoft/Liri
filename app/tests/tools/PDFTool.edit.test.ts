/**
 * PDFTool 常用编辑：watermark / page_numbers / set_metadata
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFTool } from '@openliri/tool-office';
import {
  getPdfMetadata,
  getPdfPageBoxes,
  getPdfPageCount,
} from '@openliri/infra/media/doc/pdfPageOperations';
import { extractDocument } from '@openliri/infra/media/doc/documentReadService';

function buildPdf(pageCount: number, width = 400, height = 600): Buffer {
  const bodies: Record<number, string> = {};
  const pageIds: number[] = [];
  const stream = '0 0 1 rg 20 20 100 100 re f';
  for (let i = 0; i < pageCount; i++) {
    const pageId = 3 + i * 2;
    const contentId = pageId + 1;
    pageIds.push(pageId);
    bodies[pageId] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Contents ${contentId} 0 R >>`;
    bodies[contentId] =
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  }
  bodies[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  bodies[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageCount} >>`;
  const totalObjs = 2 + pageCount * 2;
  let pdf = '%PDF-1.4\n';
  const offsets = new Array<number>(totalObjs + 1).fill(0);
  for (let n = 1; n <= totalObjs; n++) {
    offsets[n] = pdf.length;
    pdf += `${n} 0 obj\n${bodies[n]}\nendobj\n`;
  }
  const xrefStart = pdf.length;
  pdf += `xref\n0 ${totalObjs + 1}\n0000000000 65535 f \n`;
  for (let n = 1; n <= totalObjs; n++) {
    pdf += `${String(offsets[n]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${totalObjs + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

const CTX = {} as never;

describe('PDFTool 常用编辑', () => {
  let dir = '';
  let outDir = '';
  let pdfPath = '';
  let tool: PDFTool;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'pdf-edit-tool-'));
    outDir = mkdtempSync(join(tmpdir(), 'pdf-edit-out-'));
    pdfPath = join(dir, 'source.pdf');
    writeFileSync(pdfPath, buildPdf(2));
    tool = new PDFTool(() => outDir);
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  });

  it('watermark：按页添加居中文字水印，产物可抽取到水印文本', async () => {
    const r = await tool.execute(
      {
        action: 'watermark',
        filepath: pdfPath,
        text: 'CONFIDENTIAL',
        pages: '1',
        opacity: 0.4,
        font_size: 30,
        color: '#CC0000',
        filename: 'watermarked.pdf',
      },
      CTX
    );
    expect(r.success).toBe(true);
    const data = r.data as { filePath: string; pages: number };
    expect(data.pages).toBe(2);
    expect(await getPdfPageCount(readFileSync(data.filePath))).toBe(2);
    const extracted = await extractDocument(data.filePath);
    expect(extracted.pagesText?.[0] ?? '').toContain('CONFIDENTIAL');
    expect(extracted.pagesText?.[1] ?? '').not.toContain('CONFIDENTIAL');
  });

  it('page_numbers：支持页码范围、格式占位符与起始编号', async () => {
    const all = await tool.execute(
      {
        action: 'page_numbers',
        filepath: pdfPath,
        pages: '1-2',
        page_number_format: 'Page {page} of {total}',
        filename: 'numbered.pdf',
      },
      CTX
    );
    expect(all.success).toBe(true);
    const allData = all.data as { filePath: string };
    const allText = await extractDocument(allData.filePath);
    const normalize = (value: string) => value.replace(/\s+/g, '');
    expect(normalize(allText.pagesText?.[0] ?? '')).toContain('Page1of2');
    expect(normalize(allText.pagesText?.[1] ?? '')).toContain('Page2of2');

    const selected = await tool.execute(
      {
        action: 'page_numbers',
        filepath: pdfPath,
        pages: '2',
        start_number: 5,
        page_number_format: 'N{page}',
        position: 'top-right',
        filename: 'numbered-selected.pdf',
      },
      CTX
    );
    expect(selected.success).toBe(true);
    const selectedData = selected.data as { filePath: string };
    const selectedText = await extractDocument(selectedData.filePath);
    expect(selectedText.pagesText?.[0] ?? '').not.toContain('N5');
    expect(selectedText.pagesText?.[1] ?? '').toContain('N5');
  });

  it('watermark：中文水印在系统 CJK 字体可用时正常嵌入（缺失则明确 FONT_UNAVAILABLE）', async () => {
    const r = await tool.execute(
      {
        action: 'watermark',
        filepath: pdfPath,
        text: '机密',
        pages: '1',
        filename: 'watermark-cjk.pdf',
      },
      CTX
    );
    if (!r.success) {
      expect(String(r.error)).toContain('FONT_UNAVAILABLE');
      return;
    }
    const data = r.data as { filePath: string };
    const extracted = await extractDocument(data.filePath);
    expect(extracted.pagesText?.[0] ?? '').toContain('机密');
  });

  it('text_overlay：在指定页坐标叠加文字并读回', async () => {
    const r = await tool.execute(
      {
        action: 'text_overlay',
        filepath: pdfPath,
        text: 'OVERLAY-NOTE',
        page: 2,
        x: 40,
        y: 80,
        font_size: 14,
        filename: 'overlay.pdf',
      },
      CTX
    );
    expect(r.success).toBe(true);
    const data = r.data as { filePath: string; pages: number };
    expect(data.pages).toBe(2);
    const text = await extractDocument(data.filePath);
    expect(text.pagesText?.[0] ?? '').not.toContain('OVERLAY-NOTE');
    expect(text.pagesText?.[1] ?? '').toContain('OVERLAY-NOTE');
  });

  it('image_overlay：支持 PNG 图片叠加（未指定宽高时按页自动等比缩放）', async () => {
    const pngPath = join(dir, 'dot.png');
    writeFileSync(
      pngPath,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z9ZsAAAAASUVORK5CYII=',
        'base64'
      )
    );
    const r = await tool.execute(
      {
        action: 'image_overlay',
        filepath: pdfPath,
        image_path: pngPath,
        page: 1,
        x: 20,
        y: 20,
        filename: 'image-overlay.pdf',
      },
      CTX
    );
    expect(r.success).toBe(true);
    const data = r.data as { filePath: string; pages: number };
    expect(data.pages).toBe(2);
    expect(existsSync(data.filePath)).toBe(true);
  });

  it('duplicate_pages：复制指定页并插入到 after_page 之后', async () => {
    const r = await tool.execute(
      {
        action: 'duplicate_pages',
        filepath: pdfPath,
        pages: '1',
        after_page: 2,
        filename: 'duplicated.pdf',
      },
      CTX
    );
    expect(r.success).toBe(true);
    const data = r.data as { filePath: string; pages: number };
    expect(data.pages).toBe(3);
    expect(await getPdfPageCount(readFileSync(data.filePath))).toBe(3);
  });

  it('stamp / annotation：叠加印章框与高亮/便签批注', async () => {
    const stamp = await tool.execute(
      {
        action: 'stamp',
        filepath: pdfPath,
        text: 'APPROVED-STAMP',
        pages: '1',
        x: 60,
        y: 320,
        filename: 'stamped.pdf',
      },
      CTX
    );
    expect(stamp.success).toBe(true);
    const stampData = stamp.data as { filePath: string; pages: number };
    expect(stampData.pages).toBe(2);
    const stampText = await extractDocument(stampData.filePath);
    expect(stampText.pagesText?.[0] ?? '').toContain('APPROVED-STAMP');
    expect(stampText.pagesText?.[1] ?? '').not.toContain('APPROVED-STAMP');

    const note = await tool.execute(
      {
        action: 'annotation',
        annotation_type: 'note',
        filepath: pdfPath,
        page: 2,
        text: 'NOTE-TEXT',
        x: 60,
        y: 320,
        filename: 'annotated.pdf',
      },
      CTX
    );
    expect(note.success).toBe(true);
    const noteData = note.data as { filePath: string };
    const noteText = await extractDocument(noteData.filePath);
    expect(noteText.pagesText?.[1] ?? '').toContain('NOTE-TEXT');

    const highlight = await tool.execute(
      {
        action: 'annotation',
        filepath: pdfPath,
        page: 1,
        x: 40,
        y: 40,
        width: 120,
        height: 18,
        filename: 'highlighted.pdf',
      },
      CTX
    );
    expect(highlight.success).toBe(true);
  });

  it('fill_form / image_overlay 缺参数 fail-closed', async () => {
    const badForm = await tool.execute(
      { action: 'fill_form', filepath: pdfPath },
      CTX
    );
    expect(badForm.success).toBe(false);
    expect(String(badForm.error)).toContain('fields');
    const badImage = await tool.execute(
      { action: 'image_overlay', filepath: pdfPath, page: 1 },
      CTX
    );
    expect(badImage.success).toBe(false);
    expect(String(badImage.error)).toContain('image_path');
  });

  it('set_metadata：更新 title/author/subject/keywords 并可读回', async () => {
    const r = await tool.execute(
      {
        action: 'set_metadata',
        filepath: pdfPath,
        title: '季度报告',
        author: 'Liri',
        subject: 'PDF 编辑测试',
        keywords: ['季度', '报告'],
        filename: 'metadata.pdf',
      },
      CTX
    );
    expect(r.success).toBe(true);
    const data = r.data as { filePath: string; pages: number };
    expect(data.pages).toBe(2);
    expect(existsSync(data.filePath)).toBe(true);
    const metadata = await getPdfMetadata(readFileSync(data.filePath));
    expect(metadata.title).toBe('季度报告');
    expect(metadata.author).toBe('Liri');
    expect(metadata.subject).toBe('PDF 编辑测试');
    expect(metadata.keywords).toEqual(['季度', '报告']);
  });

  it('split：逐页拆分并返回 files 列表', async () => {
    const r = await tool.execute(
      { action: 'split', filepath: pdfPath, filename: 'chapters.pdf' },
      CTX
    );
    expect(r.success).toBe(true);
    const data = r.data as {
      filePath: string;
      pages: number;
      files: Array<{
        filename: string;
        filePath: string;
        pages: number;
        range: string;
      }>;
    };
    expect(data.pages).toBe(2);
    expect(data.files).toHaveLength(2);
    expect(data.files.map((file) => file.range)).toEqual(['1', '2']);
    expect(data.files[0]?.filename).toBe('chapters-part1.pdf');
    expect(data.filePath).toBe(data.files[0]?.filePath);
    for (const file of data.files) {
      expect(existsSync(file.filePath)).toBe(true);
      expect(file.pages).toBe(1);
      expect(await getPdfPageCount(readFileSync(file.filePath))).toBe(1);
    }

    const ranged = await tool.execute(
      {
        action: 'split',
        filepath: pdfPath,
        split_ranges: ['1', '2'],
        filename: 'ranged.pdf',
      },
      CTX
    );
    expect(ranged.success).toBe(true);
    expect((ranged.data as { files: unknown[] }).files).toHaveLength(2);
  });

  it('crop：按边距裁剪指定页 CropBox，不影响其他页', async () => {
    const r = await tool.execute(
      {
        action: 'crop',
        filepath: pdfPath,
        pages: '1',
        top: 10,
        left: 20,
        filename: 'cropped.pdf',
      },
      CTX
    );
    expect(r.success).toBe(true);
    const data = r.data as { filePath: string; pages: number };
    expect(data.pages).toBe(2);
    const boxes = await getPdfPageBoxes(readFileSync(data.filePath));
    expect(boxes[0]?.cropBox).toEqual({
      x: 20,
      y: 0,
      width: 380,
      height: 590,
    });
    expect(boxes[1]?.cropBox).toEqual({
      x: 0,
      y: 0,
      width: 400,
      height: 600,
    });

    const tooLarge = await tool.execute(
      {
        action: 'crop',
        filepath: pdfPath,
        top: 700,
        filename: 'bad-crop.pdf',
      },
      CTX
    );
    expect(tooLarge.success).toBe(false);
    expect(String(tooLarge.error)).toContain('INVALID_ARGUMENT');
  });

  it('insert_blank_page：在指定页后插入自定义尺寸空白页', async () => {
    const r = await tool.execute(
      {
        action: 'insert_blank_page',
        filepath: pdfPath,
        after_page: 1,
        blank_count: 2,
        width: 200,
        height: 100,
        filename: 'blank-inserted.pdf',
      },
      CTX
    );
    expect(r.success).toBe(true);
    const data = r.data as { filePath: string; pages: number };
    expect(data.pages).toBe(4);
    const boxes = await getPdfPageBoxes(readFileSync(data.filePath));
    expect(boxes.map((box) => box.mediaBox.width)).toEqual([
      400, 200, 200, 400,
    ]);
    expect(boxes.map((box) => box.mediaBox.height)).toEqual([
      600, 100, 100, 600,
    ]);
    // 缺省尺寸沿用相邻页
    const appended = await tool.execute(
      {
        action: 'insert_blank_page',
        filepath: pdfPath,
        filename: 'blank-appended.pdf',
      },
      CTX
    );
    expect(appended.success).toBe(true);
    const appendedBoxes = await getPdfPageBoxes(
      readFileSync((appended.data as { filePath: string }).filePath)
    );
    expect(appendedBoxes).toHaveLength(3);
    expect(appendedBoxes[2]?.mediaBox.width).toBe(400);
    expect(appendedBoxes[2]?.mediaBox.height).toBe(600);
  });

  it('insert_pages：从另一个 PDF 插入指定页到开头', async () => {
    const sourcePath = join(dir, 'source-small.pdf');
    writeFileSync(sourcePath, buildPdf(2, 300, 500));
    const r = await tool.execute(
      {
        action: 'insert_pages',
        filepath: pdfPath,
        source_filepath: sourcePath,
        pages: '2',
        after_page: 0,
        filename: 'pages-inserted.pdf',
      },
      CTX
    );
    expect(r.success).toBe(true);
    const data = r.data as { filePath: string; pages: number };
    expect(data.pages).toBe(3);
    const boxes = await getPdfPageBoxes(readFileSync(data.filePath));
    expect(boxes.map((box) => box.mediaBox.width)).toEqual([300, 400, 400]);
    expect(boxes.map((box) => box.mediaBox.height)).toEqual([500, 600, 600]);
  });

  it('缺参数 / 非法属性 fail-closed', async () => {
    const noText = await tool.execute(
      { action: 'watermark', filepath: pdfPath },
      CTX
    );
    expect(noText.success).toBe(false);
    expect(String(noText.error)).toContain('text');

    const badOpacity = await tool.execute(
      {
        action: 'watermark',
        filepath: pdfPath,
        text: 'DRAFT',
        opacity: 2,
        filename: 'bad-opacity.pdf',
      },
      CTX
    );
    expect(badOpacity.success).toBe(false);
    expect(String(badOpacity.error)).toContain('INVALID_ARGUMENT');

    const badPosition = await tool.execute(
      {
        action: 'page_numbers',
        filepath: pdfPath,
        position: 'diagonal',
        filename: 'bad-position.pdf',
      },
      CTX
    );
    expect(badPosition.success).toBe(false);
    expect(String(badPosition.error)).toContain('position');

    const noMeta = await tool.execute(
      { action: 'set_metadata', filepath: pdfPath },
      CTX
    );
    expect(noMeta.success).toBe(false);
    expect(String(noMeta.error)).toContain('set_metadata');

    const noSource = await tool.execute(
      { action: 'insert_pages', filepath: pdfPath },
      CTX
    );
    expect(noSource.success).toBe(false);
    expect(String(noSource.error)).toContain('source_filepath');

    const badSplit = await tool.execute(
      { action: 'split', filepath: pdfPath, split_ranges: [] },
      CTX
    );
    expect(badSplit.success).toBe(false);
    expect(String(badSplit.error)).toContain('split_ranges');

    const noCrop = await tool.execute(
      { action: 'crop', filepath: pdfPath, filename: 'no-crop.pdf' },
      CTX
    );
    expect(noCrop.success).toBe(false);
    expect(String(noCrop.error)).toContain('裁剪');
  });
});
