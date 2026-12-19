import { BaseConverter } from '../engine/BaseConverter';
import type { ConversionResult, ConversionContext } from '../engine/types';
import { PRIORITY_SPECIFIC_FILE_FORMAT } from '../engine/types';
import { AppError } from '@openliri/infra/error';
import { ErrorCodes } from '@openliri/infra/error';
import { extractPdfDocumentFromBuffer } from '@openliri/infra/media/doc/PdfDocumentExtractor';

/**
 * 旧 PdfConverter 收敛到 infra 统一 `PdfDocumentExtractor`（2026-12-19，Phase 1 OFF-17）：
 * 复用 blocks/tables 结构与 cMap 加载，不再自行加载第二套 pdfjs。
 */
export class PdfConverter extends BaseConverter {
  override readonly name = 'pdf';
  override readonly priority = PRIORITY_SPECIFIC_FILE_FORMAT;
  override readonly supportedExtensions = ['.pdf'];
  override readonly supportedMimeTypes = ['application/pdf'];

  override async convert(
    context: ConversionContext
  ): Promise<ConversionResult> {
    const buffer =
      typeof context.content === 'string'
        ? Buffer.from(context.content, 'utf-8')
        : context.content;

    if (buffer.length === 0) {
      return { markdown: '' };
    }

    try {
      const extracted = await extractPdfDocumentFromBuffer(
        buffer,
        context.fileInfo.path
      );
      const pages = extracted.pagesText ?? [];
      return {
        markdown: pages.filter(Boolean).join('\n\n'),
        pages,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (
        message.includes('pdfjs-dist') &&
        (message.includes('不可用') || message.includes('未加载'))
      ) {
        const hint = [
          'PDF 转换功能不可用',
          '缺少内部依赖 pdfjs-dist',
          '如需使用 PDF 转换功能，请在项目目录运行：',
          '  bun add pdfjs-dist',
        ].join('\n');
        throw AppError.fromCode(ErrorCodes.MISSING_DEPENDENCY, {
          context: {
            dependency: 'pdfjs-dist',
            format: 'pdf',
            note: hint,
            userHint: hint,
          },
          cause: err instanceof Error ? err : new Error(String(err)),
        });
      }
      throw err;
    }
  }
}
