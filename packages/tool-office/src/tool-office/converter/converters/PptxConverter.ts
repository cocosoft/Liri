import { BaseConverter } from '../engine/BaseConverter';
import type { ConversionResult, ConversionContext } from '../engine/types';
import { PRIORITY_SPECIFIC_FILE_FORMAT } from '../engine/types';
import { extractPptxBuffer } from '@openliri/infra/media/doc/PptxExtractor';

/**
 * 旧 PptxConverter 收敛到 infra 统一 `PptxExtractor` 实现（2026-12-19，Phase 1 OFF-17）：
 * 保留放映顺序与演讲者备注，不再维护第二套逐页读取实现。
 */
export class PptxConverter extends BaseConverter {
  override readonly name = 'pptx';
  override readonly priority = PRIORITY_SPECIFIC_FILE_FORMAT;
  override readonly supportedExtensions = ['.pptx'];
  override readonly supportedMimeTypes = [
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  ];

  override async convert(
    context: ConversionContext
  ): Promise<ConversionResult> {
    const buffer =
      typeof context.content === 'string'
        ? Buffer.from(context.content, 'utf-8')
        : context.content;

    const extracted = extractPptxBuffer(buffer, context.fileInfo.path);
    const hasText = (extracted.pagesText ?? []).some(
      (page) => page.trim().length > 0
    );
    if (!hasText) {
      return { markdown: '*空演示文稿*' };
    }
    return { markdown: extracted.markdown ?? '' };
  }
}
