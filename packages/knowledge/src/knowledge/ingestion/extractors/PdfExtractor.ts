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
 * K1 PDF 摄取策略（2026-12-13 起：解析在 infra，策略在 knowledge）
 *
 * ## 拆分原因（方案 D-2 第 3 步）
 * 此前本文件自带一套 pdfjs 读法，与 `infra/media/pdf/PdfTextLayer` 形成双轨，
 * 且**未加载 cMap**（中文 PDF 易丢字）。现文本层解析统一由
 * `@openliri/infra/media/doc/PdfDocumentExtractor` 提供（含 cMap、blocks/tables）。
 *
 * 本文件只保留 knowledge **自己的策略**：
 * 文本层稀薄（扫描件）时是否降级到 L2 OCR —— 这依赖 knowledge 的 worker 与
 * 配置（`KNOWLEDGE_PDF_OCR` / `knowledge.json`），infra 不应感知。
 */
import { PdfDocumentExtractor } from '@openliri/infra/media/doc/PdfDocumentExtractor';
import type {
  ExtractedDocument,
  DocumentExtractor,
} from '@openliri/infra/media/doc/types';
import { getLogger } from '@openliri/infra/monitoring';
import { isPdfOcrEnabled, ocrExtractPdf, requiresOcr } from './PdfOcrExtractor';

const logger = getLogger('knowledge:ingest:pdf');

/** 无状态解析器（复用 infra 实现，避免每次摄取重复加载 pdfjs 模块） */
const parser = new PdfDocumentExtractor();

export class PdfExtractor implements DocumentExtractor {
  readonly extensions = ['.pdf'];

  async extract(path: string): Promise<ExtractedDocument> {
    const doc = await parser.extract(path);

    // R1：扫描件（文本层稀薄）→ OCR 降级（默认关，KNOWLEDGE_PDF_OCR=1 开启）
    if (requiresOcr(doc.text, doc.meta.pageCount ?? 0)) {
      if (isPdfOcrEnabled()) {
        logger.info('PDF 文本层稀薄，触发 L2 OCR', {
          path,
          charCount: doc.text.length,
        });
        return ocrExtractPdf(path);
      }
      logger.info('PDF 文本层稀薄，OCR 未启用', {
        path,
        charCount: doc.text.length,
      });
    }

    return doc;
  }
}
