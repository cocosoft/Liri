/**
 * P3：PDF 文本抽取（复用 infra 统一 pdfjs 加载入口 `PdfTextLayer`）
 *
 * 供 `web_search` 的 `fetchTopN` 正文抓取复用；只取前 5 页、最多 `maxChars`，
 * 扫描件/解析失败返回空串（调用方保留原 snippet，不伪造正文）。
 */

import { openPdfTextDocumentFromBuffer } from '@openliri/infra/media/pdf/PdfTextLayer';
import { pdfPageToText } from '@openliri/infra/media/doc/PdfDocumentExtractor';

const WEB_SEARCH_PDF_MAX_PAGES = 5;

export async function extractPdfTextFromBuffer(
  data: ArrayBuffer,
  maxChars = 4000
): Promise<string> {
  try {
    const doc = await openPdfTextDocumentFromBuffer(Buffer.from(data));
    try {
      const pageCount = Math.min(doc.totalPages, WEB_SEARCH_PDF_MAX_PAGES);
      const pages = await doc.extractPages(
        Array.from({ length: pageCount }, (_, index) => index + 1)
      );
      const text = pages.map(pdfPageToText).join('\n');
      return text.replace(/\s+/g, ' ').trim().slice(0, maxChars);
    } finally {
      await doc.close();
    }
  } catch {
    // PDF 解析失败（扫描件 / 加密 / 依赖缺失）⇒ 返回空串，由调用方保留原结果
    return '';
  }
}
