/**
 * PDF 叠加式编辑动作（Phase 2）：text_overlay / image_overlay / fill_form。
 * 供 PDFTool 独立执行与共享草稿会话复用；参数缺失/非法一律抛 PdfPageOperationError。
 */
import { resolve } from 'node:path';
import {
  addPdfImageOverlayBuffer,
  addPdfTextOverlayBuffer,
  fillPdfFormBuffer,
  PdfPageOperationError,
} from '@openliri/infra/media/doc/pdfPageOperations';

export type PdfOverlayAction = 'text_overlay' | 'image_overlay' | 'fill_form';

export async function applyPdfOverlayAction(
  action: PdfOverlayAction,
  sourceBuffer: Buffer,
  input: Record<string, unknown>
): Promise<Buffer> {
  if (action === 'text_overlay') {
    const text = typeof input.text === 'string' ? input.text : '';
    if (!text.trim()) {
      throw new PdfPageOperationError(
        'INVALID_ARGUMENT',
        'text_overlay 需要 text 指定叠加文本'
      );
    }
    const overlayPage =
      typeof input.page === 'number' && Number.isInteger(input.page)
        ? input.page
        : 1;
    return addPdfTextOverlayBuffer(sourceBuffer, {
      text,
      page: overlayPage,
      x: typeof input.x === 'number' ? input.x : undefined,
      y: typeof input.y === 'number' ? input.y : undefined,
      fontSize:
        typeof input.font_size === 'number' ? input.font_size : undefined,
      color: typeof input.color === 'string' ? input.color : undefined,
      opacity: typeof input.opacity === 'number' ? input.opacity : undefined,
      rotation: typeof input.rotation === 'number' ? input.rotation : undefined,
    });
  }
  if (action === 'image_overlay') {
    const imagePath =
      typeof input.image_path === 'string' ? input.image_path.trim() : '';
    if (!imagePath) {
      throw new PdfPageOperationError(
        'INVALID_ARGUMENT',
        'image_overlay 需要 image_path 指定图片文件'
      );
    }
    const overlayPage =
      typeof input.page === 'number' && Number.isInteger(input.page)
        ? input.page
        : 1;
    return addPdfImageOverlayBuffer(sourceBuffer, {
      imagePath: resolve(imagePath),
      page: overlayPage,
      x: typeof input.x === 'number' ? input.x : undefined,
      y: typeof input.y === 'number' ? input.y : undefined,
      width: typeof input.width === 'number' ? input.width : undefined,
      height: typeof input.height === 'number' ? input.height : undefined,
      opacity: typeof input.opacity === 'number' ? input.opacity : undefined,
    });
  }
  const rawFields = input.fields;
  if (!rawFields || typeof rawFields !== 'object' || Array.isArray(rawFields)) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      'fill_form 需要 fields 对象（字段名 → 值）'
    );
  }
  const fields: Record<string, string> = {};
  for (const [key, value] of Object.entries(
    rawFields as Record<string, unknown>
  )) {
    if (value !== undefined && value !== null) fields[key] = String(value);
  }
  if (Object.keys(fields).length === 0) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      'fill_form 需要至少一个字段值'
    );
  }
  return fillPdfFormBuffer(sourceBuffer, fields, input.flatten === true);
}
