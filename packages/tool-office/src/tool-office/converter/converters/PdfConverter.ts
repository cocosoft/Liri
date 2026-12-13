import { BaseConverter } from '../engine/BaseConverter';
import type { ConversionResult, ConversionContext } from '../engine/types';
import { PRIORITY_SPECIFIC_FILE_FORMAT } from '../engine/types';
import { AppError, handleError } from '@openliri/infra/error';
import { ErrorCodes } from '@openliri/infra/error';
import { resolve, dirname } from 'path';
import { resolvePdfjsCMapBaseUrl } from '@openliri/infra/media/pdf/pdfjsCMap';
import {
  loadExternal,
  resolvePdfjsDistPath,
} from '@openliri/infra/utils/externalDeps';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('tools:converter:converters:PdfConverter');

let _depError: Error | null = null;
let _pdfjsLib: any = null;
let _cMapUrl: string | undefined;
let _loadAttempted = false;

function ensurePdfJsLoaded(): void {
  if (_loadAttempted) return;
  _loadAttempted = true;

  // 尝试1: 标准 require（开发模式 bun run 下正常工作）
  try {
    _pdfjsLib = require('pdfjs-dist/legacy/build/pdf');
    const pdfjsDistPath = dirname(require.resolve('pdfjs-dist/package.json'));
    // 2026-12-13：与 PdfTextLayer 同源（`pdfjsCMap.ts`）—— file:// 在 node 侧工厂会 ENOENT
    _cMapUrl = resolvePdfjsCMapBaseUrl(resolve(pdfjsDistPath, 'cmaps'));
    return;
  } catch (err) {
    handleError(err, { module: 'tools:converter', action: 'loadPdfjs1' });
  }

  // 尝试2: 通过共享 externalDeps 解析（编译产物中基于 exe 真实路径，绕开 import.meta.url 虚拟路径）
  try {
    _pdfjsLib = loadExternal('pdfjs-dist/legacy/build/pdf');
    const pdfjsDistPath = resolvePdfjsDistPath();
    _cMapUrl = resolvePdfjsCMapBaseUrl(resolve(pdfjsDistPath, 'cmaps'));
    return;
  } catch (err) {
    handleError(err, { module: 'tools:converter', action: 'loadPdfjs2' });
  }

  // 尝试3: 最终回退，加载未指定 legacy 的版本
  try {
    _pdfjsLib = require('pdfjs-dist');
  } catch (e2) {
    _depError = e2 as Error;
  }
}

export class PdfConverter extends BaseConverter {
  override readonly name = 'pdf';
  override readonly priority = PRIORITY_SPECIFIC_FILE_FORMAT;
  override readonly supportedExtensions = ['.pdf'];
  override readonly supportedMimeTypes = ['application/pdf'];

  override async convert(
    context: ConversionContext
  ): Promise<ConversionResult> {
    ensurePdfJsLoaded();

    if (_depError) {
      const hint = [
        'PDF 转换功能不可用',
        '缺少可选依赖 pdfjs-dist',
        '如需使用 PDF 转换功能，请在项目目录运行：',
        '  bun add pdfjs-dist',
        '若已安装，请确保 pdfjs-dist 在 node_modules 中且版本兼容',
      ].join('\n');
      throw AppError.fromCode(ErrorCodes.MISSING_DEPENDENCY, {
        context: {
          dependency: 'pdfjs-dist',
          format: 'pdf',
          note: hint,
          userHint: hint,
        },
        cause: _depError,
      });
    }

    const buffer =
      typeof context.content === 'string'
        ? Buffer.from(context.content, 'utf-8')
        : context.content;

    if (buffer.length === 0) {
      return { markdown: '' };
    }

    const doc = await _pdfjsLib.getDocument({
      data: new Uint8Array(buffer),
      disableFontFace: true,
      cMapUrl: _cMapUrl,
      cMapPacked: true,
    }).promise;
    const pages: string[] = [];

    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      const text = content.items.map((item: any) => item.str).join(' ');
      // 2026-12-06：保留**逐页数组**（空页也占位），供 file_read 的 page/pageRange 使用；
      // markdown 仍保持原行为（跳过空页、双换行拼接）。
      pages.push(text.trim());
    }

    return {
      markdown: pages.filter(Boolean).join('\n\n'),
      pages,
    };
  }
}
