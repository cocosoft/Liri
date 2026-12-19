import { BaseConverter } from '../engine/BaseConverter';
import type { ConversionResult, ConversionContext } from '../engine/types';
import { PRIORITY_SPECIFIC_FILE_FORMAT } from '../engine/types';
import { extractXlsxMarkdown } from '@openliri/infra/media/doc/XlsxExtractor';

/**
 * 旧 XlsxConverter 收敛为 infra 统一抽取实现（2026-12-19，Phase 1 OFF-17）。
 * 避免与 documentReadService 的 XlsxExtractor 双轨（公式/类型/宽列表行为不一致）。
 */
export class XlsxConverter extends BaseConverter {
  override readonly name: string = 'xlsx';
  override readonly priority = PRIORITY_SPECIFIC_FILE_FORMAT;
  override readonly supportedExtensions = ['.xlsx'];
  override readonly supportedMimeTypes = [
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ];

  override async convert(
    context: ConversionContext
  ): Promise<ConversionResult> {
    const buffer =
      typeof context.content === 'string'
        ? Buffer.from(context.content, 'utf-8')
        : context.content;
    return { markdown: extractXlsxMarkdown(buffer) };
  }
}
