/**
 * PDF 页面级操作（pdf-lib 矢量复制）：切片 / 提取 / 合并 / 旋转 / 重排 / 删除
 */
import { describe, expect, it } from 'bun:test';
import {
  deletePdfPagesBuffer,
  extractPdfPagesBuffer,
  getPdfPageCount,
  getPdfPageRotationAngles,
  mergePdfBuffers,
  PdfPageOperationError,
  reorderPdfPagesBuffer,
  rotatePdfPagesBuffer,
  slicePdfPagesBuffer,
} from '@openliri/infra/media/doc/pdfPageOperations';

function buildPdf(pageCount: number): Buffer {
  const bodies: Record<number, string> = {};
  const pageIds: number[] = [];
  const stream = '0 0 1 rg 20 20 100 100 re f';
  for (let i = 0; i < pageCount; i++) {
    const pageId = 3 + i * 2;
    const contentId = pageId + 1;
    pageIds.push(pageId);
    bodies[pageId] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents ${contentId} 0 R >>`;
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

describe('pdfPageOperations（矢量页复制）', () => {
  it('slicePdfPagesBuffer：按范围切片并保留矢量内容', async () => {
    const src = buildPdf(3);
    expect(await getPdfPageCount(src)).toBe(3);
    const sliced = await slicePdfPagesBuffer(src, '1,3');
    expect(sliced.pageCount).toBe(2);
    expect(await getPdfPageCount(sliced.buffer)).toBe(2);
    expect(sliced.buffer.includes(Buffer.from('/DCTDecode'))).toBe(false);

    await expect(slicePdfPagesBuffer(src, '9-10')).rejects.toMatchObject({
      code: 'PAGE_RANGE_INVALID',
    });
  });

  it('extractPdfPagesBuffer：按指定顺序提取页面', async () => {
    const out = await extractPdfPagesBuffer(buildPdf(3), [3, 1]);
    expect(await getPdfPageCount(out)).toBe(2);
    await expect(
      extractPdfPagesBuffer(buildPdf(2), [3])
    ).rejects.toBeInstanceOf(PdfPageOperationError);
  });

  it('mergePdfBuffers：合并两个 PDF 的页面顺序与总数', async () => {
    const merged = await mergePdfBuffers([buildPdf(2), buildPdf(1)]);
    expect(await getPdfPageCount(merged)).toBe(3);
    await expect(mergePdfBuffers([])).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
  });

  it('rotatePdfPagesBuffer：指定页旋转并叠加角度', async () => {
    const out = await rotatePdfPagesBuffer(buildPdf(2), [1], 90);
    expect(await getPdfPageRotationAngles(out)).toEqual([90, 0]);

    const twice = await rotatePdfPagesBuffer(out, 'all', -90);
    expect(await getPdfPageRotationAngles(twice)).toEqual([0, 270]);
  });

  it('reorderPdfPagesBuffer / deletePdfPagesBuffer：重排与删除', async () => {
    const reordered = await reorderPdfPagesBuffer(buildPdf(3), [3, 2, 1]);
    expect(await getPdfPageCount(reordered)).toBe(3);
    const deleted = await deletePdfPagesBuffer(buildPdf(3), [2]);
    expect(await getPdfPageCount(deleted)).toBe(2);

    await expect(
      reorderPdfPagesBuffer(buildPdf(3), [1, 2])
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(deletePdfPagesBuffer(buildPdf(1), [1])).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
  });
});
