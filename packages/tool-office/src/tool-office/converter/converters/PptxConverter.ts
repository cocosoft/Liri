import { BaseConverter } from '../engine/BaseConverter';
import type { ConversionResult, ConversionContext } from '../engine/types';
import { PRIORITY_SPECIFIC_FILE_FORMAT } from '../engine/types';
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import {
  extractSlideText,
  PPTX_SLIDE_ENTRY,
} from '@openliri/infra/media/doc/PptxExtractor';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('tools:converter:converters:PptxConverter');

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

    const zip = ZipArchive.open(buffer);

    const slideEntries = zip
      .names()
      .map((name) => ({ name, matched: PPTX_SLIDE_ENTRY.exec(name) }))
      .filter(
        (item): item is { name: string; matched: RegExpExecArray } =>
          item.matched !== null
      )
      .sort((a, b) => Number(a.matched[1]) - Number(b.matched[1]));

    const parts: string[] = [];

    for (const entry of slideEntries) {
      const slideNum = entry.matched[1];
      const xml = zip.readText(entry.name);

      const text = extractSlideText(xml);
      if (text.length > 0) {
        parts.push(`## 幻灯片 ${slideNum}\n\n${text}`);
      }
    }

    if (parts.length === 0) {
      return { markdown: '*空演示文稿*' };
    }

    return { markdown: parts.join('\n\n') };
  }
}
