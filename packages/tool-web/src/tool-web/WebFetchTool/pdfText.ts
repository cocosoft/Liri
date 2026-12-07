/**
 * P3：PDF 文本抽取（pdfjs-dist 轻量封装）
 *
 * 供 `web_search` 的 `fetchTopN` 正文抓取复用；只取前 5 页、最多 `maxChars`，
 * 扫描件/解析失败返回空串（调用方保留原 snippet，不伪造正文）。
 */

interface PdfTextItem {
  str?: string;
}

interface PdfTextContent {
  items: PdfTextItem[];
}

interface PdfPage {
  getTextContent: () => Promise<PdfTextContent>;
}

interface PdfDocument {
  numPages: number;
  getPage: (pageNumber: number) => Promise<PdfPage>;
  destroy?: () => Promise<void>;
}

interface PdfJsModule {
  getDocument: (options: Record<string, unknown>) => {
    promise: Promise<PdfDocument>;
  };
}

export async function extractPdfTextFromBuffer(
  data: ArrayBuffer,
  maxChars = 4000
): Promise<string> {
  try {
    const pdfjs =
      (await import('pdfjs-dist/legacy/build/pdf.mjs')) as unknown as PdfJsModule;
    const loading = pdfjs.getDocument({
      data: new Uint8Array(data),
      disableFontFace: true,
      useSystemFonts: true,
      verbosity: 0,
    });
    const doc = await loading.promise;
    const pages = Math.min(doc.numPages, 5);
    let text = '';
    for (let pageNumber = 1; pageNumber <= pages; pageNumber++) {
      const page = await doc.getPage(pageNumber);
      const content = await page.getTextContent();
      for (const item of content.items) {
        if (typeof item.str === 'string') text += `${item.str} `;
      }
      text += '\n';
      if (text.length >= maxChars) break;
    }
    await doc.destroy?.();
    return text.replace(/\s+/g, ' ').trim().slice(0, maxChars);
  } catch {
    // PDF 解析失败（扫描件 / 加密 / 依赖缺失）⇒ 返回空串，由调用方保留原结果
    return '';
  }
}
