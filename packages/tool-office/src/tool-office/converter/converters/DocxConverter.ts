import { HtmlConverter } from './HtmlConverter';
import type { ConversionResult, ConversionContext } from '../engine/types';
import { PRIORITY_SPECIFIC_FILE_FORMAT } from '../engine/types';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { extractDocxMarkdown } from '@openliri/infra/media/doc/DocxExtractor';

/** mammoth 解析超时：大文件/损坏 docx 可能长时间卡住，超时后抛出明确错误 */
const PARSE_TIMEOUT_MS = 30_000;

/** 带超时的 Promise 包装 */
function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new AppError(
          `${label} 超时（${ms / 1000}s），文件可能过大或损坏`,
          ErrorCategory.RESOURCE,
          ErrorSeverity.HIGH,
          'PARSE_TIMEOUT'
        )
      );
    }, ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

/**
 * 旧 DocxConverter 收敛到 infra 统一 `DocxExtractor` 实现（2026-12-19，Phase 1 OFF-17）。
 */
export class DocxConverter extends HtmlConverter {
  override readonly name = 'docx';
  override readonly priority = PRIORITY_SPECIFIC_FILE_FORMAT;
  override readonly supportedExtensions = ['.docx'];
  override readonly supportedMimeTypes = [
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ];

  override async convert(
    context: ConversionContext
  ): Promise<ConversionResult> {
    const buffer =
      typeof context.content === 'string'
        ? Buffer.from(context.content, 'utf-8')
        : context.content;

    const data = await withTimeout(
      extractDocxMarkdown(buffer),
      PARSE_TIMEOUT_MS,
      'docx 解析'
    );

    return {
      markdown: data.markdown,
      title: context.fileInfo.path.replace(/\.docx$/i, ''),
    };
  }
}
