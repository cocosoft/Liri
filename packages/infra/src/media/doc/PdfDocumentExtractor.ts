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
import {
  openPdfTextDocument,
  openPdfTextDocumentFromBuffer,
  type PdfTextDocumentHandle,
  type PdfTextPage,
} from '../pdf/PdfTextLayer';
import { buildPagedDocument } from './pages';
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

async function extractFromHandle(
  handle: PdfTextDocumentHandle,
  path: string
): Promise<ExtractedDocument> {
  try {
    const pages = Array.from(
      { length: handle.totalPages },
      (_, index) => index + 1
    );
    const structures = await handle.extractPages(pages);
    const pagesText = structures.map(pdfPageToText);
    return buildPagedDocument(path, '.pdf', pagesText);
  } finally {
    await handle.close();
  }
}

/** buffer 级统一 PDF 抽取（供旧 PdfConverter 收敛复用，保留 blocks/tables 结构）。 */
export async function extractPdfDocumentFromBuffer(
  buffer: Buffer,
  path = 'memory.pdf'
): Promise<ExtractedDocument> {
  return extractFromHandle(await openPdfTextDocumentFromBuffer(buffer), path);
}

export class PdfDocumentExtractor implements DocumentExtractor {
  readonly extensions = ['.pdf'];

  async extract(path: string): Promise<ExtractedDocument> {
    return extractFromHandle(await openPdfTextDocument(path), path);
  }
}
