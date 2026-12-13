// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * PDF 文档抽取器（2026-12-13，方案 D-2 第 3 步：合并 PDF 双轨）
 *
 * ## 双轨合并
 * 此前有两套 pdfjs 读法：
 * - `@openliri/knowledge` 的 `PdfExtractor`：只取扁平文本，**无** cMap（中文易缺字）；
 * - `infra/media/pdf/PdfTextLayer`：产出 blocks / tables / bbox，且加载 cMap。
 *
 * 现统一走 `openPdfTextDocument()`（后者），本类只负责把页结构**还原为文档 IR**
 * （`pagesText` + 页级 `locators`），供 knowledge 摄取与 `doc_inspect` 共用。
 *
 * ## 边界
 * - **不做 OCR**：扫描件判定与 OCR 触发留在 knowledge（依赖其 worker/配置），
 *   infra 只回答"文本层抽到了什么"，不擅自拉起外部进程。
 * - 失败即抛（文件不存在 / pdfjs 不可用）——由调用方决定跳过或报错，
 *   不返回空页数组（空数组会被上层误判为"扫描件"而静默走 OCR）。
 */
import { openPdfTextDocument, type PdfTextPage } from '../pdf/PdfTextLayer';
import type { DocumentExtractor, ExtractedDocument } from './types';

/**
 * 单页文本还原：正文行按阅读顺序，表格行以 `|` 连接后追加在正文之后。
 *
 * 表格行在 `blocks` 里已被移除（避免重复），因此这里单独追加；
 * 同一页内的相对顺序对分块无影响，但保证"一行文本 = 一行原文"。
 */
export function pdfPageToText(page: PdfTextPage): string {
  const lines: string[] = page.blocks.map((block) => block.text);
  for (const table of page.tables) {
    for (const row of table.rows) lines.push(row.join(' | '));
  }
  return lines.join('\n').trim();
}

export class PdfDocumentExtractor implements DocumentExtractor {
  readonly extensions = ['.pdf'];

  async extract(path: string): Promise<ExtractedDocument> {
    const handle = await openPdfTextDocument(path);
    try {
      const pages = Array.from(
        { length: handle.totalPages },
        (_, index) => index + 1
      );
      const structures = await handle.extractPages(pages);
      const pagesText = structures.map(pdfPageToText);

      // 页级行区间定位（页间以 \n\n 连接，占 2 行；页从 1 起）
      const locators: ExtractedDocument['locators'] = [];
      let lineAcc = 1;
      for (let i = 0; i < pagesText.length; i++) {
        const pageLineCount = pagesText[i].length
          ? pagesText[i].split('\n').length
          : 0;
        locators.push({
          lineStart: lineAcc,
          lineEnd: pageLineCount > 0 ? lineAcc + pageLineCount - 1 : lineAcc,
          page: i + 1,
        });
        lineAcc += pageLineCount + (i < pagesText.length - 1 ? 2 : 0);
      }

      const text = pagesText.join('\n\n');
      return {
        path,
        ext: '.pdf',
        text,
        pagesText,
        locators,
        meta: {
          pageCount: handle.totalPages,
          charCount: text.length,
        },
      };
    } finally {
      await handle.close();
    }
  }
}
