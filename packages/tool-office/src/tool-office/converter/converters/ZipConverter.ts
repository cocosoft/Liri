import { BaseConverter } from '../engine/BaseConverter';
import type { ConversionResult, ConversionContext } from '../engine/types';
import { PRIORITY_GENERIC_FILE_FORMAT } from '../engine/types';
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('tools:converter:converters:ZipConverter');

/**
 * 转换引擎引用（DI 注入，避免循环依赖）
 * ConverterEngine → ZipConverter → getConverterEngine → ConverterEngine
 */
let _convertContent:
  | ((
      fileInfo: {
        path: string;
        extension: string;
        mimeType: string;
        size: number;
      },
      buffer: Buffer
    ) => Promise<{ markdown: string }>)
  | null = null;

export function setZipConverterEngine(convertFn: typeof _convertContent): void {
  _convertContent = convertFn;
}

function getConvertContent(): NonNullable<typeof _convertContent> {
  if (!_convertContent) {
    throw new Error(
      'ConverterEngine not initialized. Call setZipConverterEngine() first.'
    );
  }
  return _convertContent;
}

export class ZipConverter extends BaseConverter {
  override readonly name = 'zip';
  override readonly priority = PRIORITY_GENERIC_FILE_FORMAT;
  override readonly supportedExtensions = ['.zip'];
  override readonly supportedMimeTypes = ['application/zip'];

  override async convert(
    context: ConversionContext
  ): Promise<ConversionResult> {
    const buffer =
      typeof context.content === 'string'
        ? Buffer.from(context.content, 'utf-8')
        : context.content;

    const zip = ZipArchive.open(buffer);
    const engine = getConvertContent();
    const parts: string[] = [];

    const entries = zip
      .list()
      .filter(
        (e) => !e.name.endsWith('/') && !e.name.startsWith('__MACOSX/')
      )
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const entryName = entry.name;
      const entryBuffer = zip.read(entryName);

      if (entryBuffer.length === 0) continue;

      try {
        const subFileInfo = {
          path: entryName,
          extension: entryName.includes('.')
            ? entryName.substring(entryName.lastIndexOf('.'))
            : '',
          mimeType: 'application/octet-stream' as const,
          size: entryBuffer.length,
        };
        const result = await engine(subFileInfo, entryBuffer);

        if (result && result.markdown.trim()) {
          parts.push(`## 文件: ${entryName}\n\n${result.markdown.trim()}`);
        }
      } catch {
        const text = entryBuffer.toString('utf-8').trim();
        if (text) {
          parts.push(`## 文件: ${entryName}\n\n${text}`);
        }
      }
    }

    if (parts.length === 0) {
      return { markdown: '*空 ZIP 文件*' };
    }

    return { markdown: parts.join('\n\n') };
  }
}
