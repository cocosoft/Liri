/**
 * PDF 叠加式编辑动作（Phase 2）：text_overlay / image_overlay / fill_form / stamp / annotation。
 * 供 PDFTool 独立执行与共享草稿会话复用；参数缺失/非法一律抛 PdfPageOperationError。
 */
import { resolve } from 'node:path';
import {
  addPdfAnnotationBuffer,
  addPdfImageOverlayBuffer,
  addPdfStampBuffer,
  addPdfTextOverlayBuffer,
  fillPdfFormBuffer,
  getPdfPageCount,
  PdfPageOperationError,
} from '@openliri/infra/media/doc/pdfPageOperations';
import { parsePdfPageSelection } from '@openliri/infra/media/pdf/PdfPageSelection';

export type PdfOverlayAction =
  | 'text_overlay'
  | 'image_overlay'
  | 'fill_form'
  | 'stamp'
  | 'annotation';

async function resolveOverlayTargets(
  input: Record<string, unknown>,
  sourceBuffer: Buffer
): Promise<{ page?: number; pages?: number[] | 'all' }> {
  const raw = input.pages;
  if (raw !== undefined && raw !== '') {
    if (raw === 'all' || raw === '*') return { pages: 'all' };
    if (Array.isArray(raw)) {
      const pages = raw.map((item) => Number(item));
      if (pages.length === 0) {
        throw new PdfPageOperationError('INVALID_ARGUMENT', 'pages 不能为空');
      }
      return { pages };
    }
    if (typeof raw === 'number') return { pages: [raw] };
    if (typeof raw === 'string') {
      const total = await getPdfPageCount(sourceBuffer);
      const selection = parsePdfPageSelection(raw.trim(), total);
      if (!selection.pages) {
        throw new PdfPageOperationError(
          'PAGE_RANGE_INVALID',
          selection.error ?? `页码范围解析失败：${raw.trim()}`
        );
      }
      return { pages: selection.pages };
    }
  }
  const page =
    typeof input.page === 'number' && Number.isInteger(input.page)
      ? input.page
      : 1;
  return { page };
}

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
  if (action === 'stamp' || action === 'annotation') {
    const targets = await resolveOverlayTargets(input, sourceBuffer);
    const common = {
      ...targets,
      ...(typeof input.x === 'number' ? { x: input.x } : {}),
      ...(typeof input.y === 'number' ? { y: input.y } : {}),
      ...(typeof input.width === 'number' ? { width: input.width } : {}),
      ...(typeof input.height === 'number' ? { height: input.height } : {}),
      ...(typeof input.opacity === 'number' ? { opacity: input.opacity } : {}),
      ...(typeof input.color === 'string' && input.color
        ? { color: input.color }
        : {}),
    };
    if (action === 'stamp') {
      const text = typeof input.text === 'string' ? input.text : '';
      if (!text.trim()) {
        throw new PdfPageOperationError(
          'INVALID_ARGUMENT',
          'stamp 需要 text 指定印章文本'
        );
      }
      return addPdfStampBuffer(sourceBuffer, {
        text,
        ...common,
        ...(typeof input.font_size === 'number'
          ? { fontSize: input.font_size }
          : {}),
        ...(typeof input.rotation === 'number'
          ? { rotation: input.rotation }
          : {}),
      });
    }
    const rawType =
      typeof input.annotation_type === 'string'
        ? input.annotation_type
        : typeof input.type === 'string'
          ? input.type
          : 'highlight';
    if (rawType !== 'highlight' && rawType !== 'note') {
      throw new PdfPageOperationError(
        'INVALID_ARGUMENT',
        'annotation_type 仅支持 highlight 或 note'
      );
    }
    return addPdfAnnotationBuffer(sourceBuffer, {
      type: rawType,
      ...common,
      ...(typeof input.text === 'string' ? { text: input.text } : {}),
      ...(typeof input.font_size === 'number'
        ? { fontSize: input.font_size }
        : {}),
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
