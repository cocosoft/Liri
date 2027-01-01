/**
 * PDF 协同编辑操作适配（Phase 2）。
 *
 * 以结构化操作（与现有 PDFTool action 参数兼容）作用于共享草稿缓冲区：
 * - 页面操作：rotate / delete_pages / reorder / crop / insert_blank_page /
 *   insert_pages / extract_pages；
 * - 叠加式编辑：watermark / page_numbers / text_overlay / image_overlay；
 * - 元数据与基础表单：set_metadata / fill_form。
 * 复用 @openliri/infra/media/doc/pdfPageOperations 的矢量实现；
 * 不支持 PDF 原文字流原地编辑、真脱敏、证书签名、merge/split 多产物（明确失败）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isPathWithin } from '@openliri/infra/environment';
import {
  addPdfAnnotationBuffer,
  addPdfImageOverlayBuffer,
  addPdfPageNumbersBuffer,
  addPdfStampBuffer,
  addPdfTextOverlayBuffer,
  addPdfWatermarkBuffer,
  computePdfImageOverlaySize,
  cropPdfPagesBuffer,
  deletePdfPagesBuffer,
  duplicatePdfPagesBuffer,
  extractPdfPagesBuffer,
  fillPdfFormBuffer,
  getPdfFormFieldsBuffer,
  getPdfPageCount,
  insertBlankPagesBuffer,
  insertPdfPagesBuffer,
  mergePdfBuffers,
  PdfPageOperationError,
  reorderPdfPagesBuffer,
  rotatePdfPagesBuffer,
  slicePdfPagesBuffer,
  updatePdfMetadataBuffer,
  type PdfPageNumberPosition,
} from '@openliri/infra/media/doc/pdfPageOperations';
import { parsePdfPageSelection } from '@openliri/infra/media/pdf/PdfPageSelection';

export interface PdfEditOperationOptions {
  /** 允许读取的外部文件根目录（image_path / source_filepath 等） */
  allowedRoots?: string[];
  /** 当前草稿对应的原文件路径（merge 时用于过滤主文件，避免重复合并） */
  primaryFilePath?: string;
}

const PDF_OVERLAY_ACTIONS = new Set([
  'text_overlay',
  'text',
  'image_overlay',
  'image',
  'stamp',
  'annotation',
  'annotate',
]);

const PDF_OVERLAY_UPDATE_KEYS = [
  'x',
  'y',
  'width',
  'height',
  'text',
  'font_size',
  'fontSize',
  'color',
  'opacity',
  'rotation',
  'image_path',
  'imagePath',
  'font_path',
  'fontPath',
  'border_width',
  'borderWidth',
  'border_color',
  'borderColor',
  'fill_color',
  'fillColor',
  'bold',
  'text_align',
  'textAlign',
  'border_radius',
  'borderRadius',
  'border_style',
  'borderStyle',
  'text_shadow',
  'textShadow',
  'text_stroke',
  'textStroke',
  'text_shadow_color',
  'textShadowColor',
  'text_shadow_offset',
  'textShadowOffset',
  'text_shadow_angle',
  'textShadowAngle',
  'text_stroke_color',
  'textStrokeColor',
  'text_stroke_width',
  'textStrokeWidth',
  'gradient_start_color',
  'gradientStartColor',
  'gradient_end_color',
  'gradientEndColor',
  'annotation_type',
  'type',
  'kind',
] as const;

function pdfOperationAction(operation: Record<string, unknown>): string {
  const value =
    typeof operation['action'] === 'string'
      ? operation['action']
      : typeof operation['op'] === 'string'
        ? operation['op']
        : '';
  return value.trim().toLowerCase();
}

export function isPdfOverlayOperation(
  operation: Record<string, unknown>
): boolean {
  return PDF_OVERLAY_ACTIONS.has(pdfOperationAction(operation));
}

/** 合并叠加对象更新参数（只允许修改坐标/样式/文本等，不允许改变动作与目标文件）。 */
export function mergePdfOverlayOperation(
  original: Record<string, unknown>,
  patch: Record<string, unknown>
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...original };
  for (const key of PDF_OVERLAY_UPDATE_KEYS) {
    if (patch[key] !== undefined) merged[key] = patch[key];
  }
  return merged;
}

export function pdfOverlayPageNumber(
  operation: Record<string, unknown>
): number {
  const page = operation['page'];
  if (typeof page === 'number' && Number.isFinite(page) && page >= 1) {
    return Math.floor(page);
  }
  if (typeof page === 'string' && /^\d+$/.test(page.trim())) {
    const value = Number(page.trim());
    if (value >= 1) return value;
  }
  const pages = operation['pages'];
  if (typeof pages === 'string') {
    const match = /(\d+)/.exec(pages);
    if (match) return Number(match[1]);
  }
  if (Array.isArray(pages) && pages.length > 0) {
    const first = Number(pages[0]);
    if (Number.isInteger(first) && first >= 1) return first;
  }
  return 1;
}

export interface PdfEditOperationResult {
  buffer: Buffer;
  summary: string;
  pageCount: number;
  referencePage?: number;
  /** 补充默认参数后的规范化操作（如未指定宽高的图片叠加计算后的尺寸） */
  normalizedOperation?: Record<string, unknown>;
}

function pick(operation: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    const value = operation[key];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

function str(operation: Record<string, unknown>, keys: string[]): string {
  const value = pick(operation, keys);
  return typeof value === 'string' ? value.trim() : '';
}

function num(
  operation: Record<string, unknown>,
  keys: string[],
  fallback?: number
): number | undefined {
  const value = pick(operation, keys);
  if (value === undefined || value === '') return fallback;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (
    typeof value === 'string' &&
    value.trim() &&
    Number.isFinite(Number(value))
  ) {
    return Number(value);
  }
  if (fallback !== undefined) return fallback;
  throw new PdfPageOperationError(
    'INVALID_ARGUMENT',
    `${keys[0]} 必须是数值（收到 ${String(value)}）`
  );
}

function bool(
  operation: Record<string, unknown>,
  keys: string[],
  fallback = false
): boolean {
  const value = pick(operation, keys);
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return fallback;
}

function assertAllowedPath(
  filePath: string,
  options: PdfEditOperationOptions,
  label: string
): string {
  if (!filePath) {
    throw new PdfPageOperationError('INVALID_ARGUMENT', `${label} 不能为空`);
  }
  const roots = (options.allowedRoots ?? []).filter(Boolean);
  if (roots.length > 0 && !roots.some((root) => isPathWithin(root, filePath))) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      `${label} 不在允许的输出/工作区目录内：${filePath}`
    );
  }
  if (!existsSync(filePath)) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      `${label} 文件不存在：${filePath}`
    );
  }
  return filePath;
}

function resolveFontPath(
  operation: Record<string, unknown>,
  options: PdfEditOperationOptions
): string | undefined {
  const raw = str(operation, ['font_path', 'fontPath']);
  if (!raw) return undefined;
  return assertAllowedPath(raw, options, 'font_path');
}

async function resolvePages(
  raw: unknown,
  totalPages: number,
  defaultAll: boolean
): Promise<number[] | 'all'> {
  if (raw === undefined || raw === null || raw === '') {
    if (defaultAll) return 'all';
    throw new PdfPageOperationError('INVALID_ARGUMENT', 'pages 不能为空');
  }
  let pages: number[] | null = null;
  if (raw === 'all' || raw === '*') return 'all';
  if (Array.isArray(raw)) {
    pages = raw.map((item) => Number(item));
  } else if (typeof raw === 'number') {
    pages = [raw];
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === 'all' || trimmed === '*') return 'all';
    const selection = parsePdfPageSelection(trimmed, totalPages);
    if (!selection.pages) {
      throw new PdfPageOperationError(
        'PAGE_RANGE_INVALID',
        selection.error ?? `页码范围解析失败：${trimmed}`
      );
    }
    pages = selection.pages;
  } else {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      `pages 格式非法：${String(raw)}`
    );
  }
  if (!Array.isArray(pages) || pages.length === 0) {
    throw new PdfPageOperationError('INVALID_ARGUMENT', 'pages 不能为空');
  }
  for (const page of pages) {
    if (!Number.isInteger(page) || page < 1 || page > totalPages) {
      throw new PdfPageOperationError(
        'INVALID_ARGUMENT',
        `页码越界：${page}（PDF 共 ${totalPages} 页）`
      );
    }
  }
  return pages;
}

function parseOrder(operation: Record<string, unknown>): number[] {
  const raw = operation['order'];
  let list: unknown = raw;
  if (typeof raw === 'string') {
    try {
      list = JSON.parse(raw) as unknown;
    } catch {
      list = raw
        .split(/[,，\s]+/)
        .map((item) => item.trim())
        .filter(Boolean);
    }
  }
  if (!Array.isArray(list) || list.length === 0) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      'order 必须是完整的页码排列数组（如 [3,1,2]）'
    );
  }
  return list.map((item) => Number(item));
}

function firstPageOf(
  pages: number[] | 'all' | undefined,
  fallback = 1
): number {
  if (Array.isArray(pages) && pages.length > 0) return pages[0]!;
  return fallback;
}

function parseKeywords(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (Array.isArray(raw)) return raw.map((item) => String(item));
  if (typeof raw === 'string') {
    return raw
      .split(/[,，]/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return undefined;
}

export async function applyPdfEditOperation(
  buffer: Buffer,
  operation: Record<string, unknown>,
  options: PdfEditOperationOptions = {}
): Promise<PdfEditOperationResult> {
  const actionRaw = str(operation, ['action', 'op']);
  if (!actionRaw) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      'PDF 操作必须提供 action/op'
    );
  }
  const action = actionRaw.toLowerCase();
  const totalPages = await getPdfPageCount(buffer);
  let resultBuffer: Buffer;
  let referencePage: number | undefined;
  let normalizedOperation: Record<string, unknown> | undefined;
  let detail = action;

  switch (action) {
    case 'rotate': {
      const pages = await resolvePages(operation['pages'], totalPages, true);
      const rotation = num(operation, ['rotation', 'angle'], 90);
      resultBuffer = await rotatePdfPagesBuffer(buffer, pages, rotation!);
      referencePage = firstPageOf(pages);
      detail = `rotate ${rotation}°`;
      break;
    }
    case 'delete_pages':
    case 'delete': {
      const pages = await resolvePages(operation['pages'], totalPages, false);
      if (pages === 'all') {
        throw new PdfPageOperationError(
          'INVALID_ARGUMENT',
          'delete_pages 不能删除全部页面'
        );
      }
      resultBuffer = await deletePdfPagesBuffer(buffer, pages);
      referencePage = 1;
      detail = `delete pages ${pages.join(',')}`;
      break;
    }
    case 'reorder': {
      const order = parseOrder(operation);
      resultBuffer = await reorderPdfPagesBuffer(buffer, order);
      referencePage = 1;
      detail = `reorder ${order.join(',')}`;
      break;
    }
    case 'crop': {
      const pages = await resolvePages(operation['pages'], totalPages, true);
      resultBuffer = await cropPdfPagesBuffer(buffer, {
        pages,
        top: num(operation, ['top'], 0),
        bottom: num(operation, ['bottom'], 0),
        left: num(operation, ['left'], 0),
        right: num(operation, ['right'], 0),
      });
      referencePage = firstPageOf(pages);
      detail = 'crop';
      break;
    }
    case 'duplicate_pages':
    case 'copy_pages': {
      const pages = await resolvePages(operation['pages'], totalPages, false);
      const afterPage = num(operation, ['after_page', 'afterPage']);
      resultBuffer = await duplicatePdfPagesBuffer(buffer, pages, afterPage);
      referencePage =
        afterPage !== undefined && afterPage > 0 ? afterPage + 1 : 1;
      detail = 'duplicate pages';
      break;
    }
    case 'insert_blank_page':
    case 'insert_blank': {
      const afterPage = num(operation, ['after_page', 'afterPage']);
      const count = num(operation, ['blank_count', 'count'], 1);
      resultBuffer = await insertBlankPagesBuffer(buffer, {
        ...(afterPage !== undefined ? { afterPage } : {}),
        count,
        width: num(operation, ['width']),
        height: num(operation, ['height']),
      });
      referencePage = afterPage && afterPage > 0 ? afterPage + 1 : 1;
      detail = 'insert blank page';
      break;
    }
    case 'insert_pages': {
      const sourcePath = assertAllowedPath(
        str(operation, ['source_filepath', 'sourceFilepath']),
        options,
        'source_filepath'
      );
      const sourceBuffer = readFileSync(sourcePath);
      const sourceTotal = await getPdfPageCount(sourceBuffer);
      const pages = await resolvePages(operation['pages'], sourceTotal, true);
      const afterPage = num(operation, ['after_page', 'afterPage']);
      resultBuffer = await insertPdfPagesBuffer(buffer, sourceBuffer, {
        pages,
        ...(afterPage !== undefined ? { afterPage } : {}),
      });
      referencePage = afterPage && afterPage > 0 ? afterPage + 1 : 1;
      detail = 'insert pages';
      break;
    }
    case 'extract_pages': {
      const raw = operation['pages'];
      if (Array.isArray(raw)) {
        const pages = await resolvePages(raw, totalPages, false);
        if (pages === 'all') {
          throw new PdfPageOperationError(
            'INVALID_ARGUMENT',
            'extract_pages 需要指定页码范围'
          );
        }
        resultBuffer = await extractPdfPagesBuffer(buffer, pages);
        referencePage = 1;
      } else if (typeof raw === 'string' && raw.trim()) {
        const sliced = await slicePdfPagesBuffer(buffer, raw.trim());
        resultBuffer = sliced.buffer;
        referencePage = 1;
      } else {
        throw new PdfPageOperationError(
          'INVALID_ARGUMENT',
          'extract_pages 需要 pages 指定页码范围'
        );
      }
      detail = 'extract pages';
      break;
    }
    case 'watermark': {
      const pages = await resolvePages(operation['pages'], totalPages, true);
      resultBuffer = await addPdfWatermarkBuffer(buffer, {
        text: str(operation, ['text']),
        pages,
        fontSize: num(operation, ['font_size', 'fontSize']),
        opacity: num(operation, ['opacity']),
        rotation: num(operation, ['rotation']),
        color: str(operation, ['color']) || undefined,
        fontPath: resolveFontPath(operation, options),
      });
      referencePage = firstPageOf(pages);
      detail = 'watermark';
      break;
    }
    case 'page_numbers':
    case 'pagenumbers': {
      const pages = await resolvePages(operation['pages'], totalPages, true);
      const format = str(operation, ['page_number_format', 'format']);
      const position = str(operation, ['position']) as
        | PdfPageNumberPosition
        | '';
      resultBuffer = await addPdfPageNumbersBuffer(buffer, {
        pages,
        ...(format ? { format } : {}),
        fontSize: num(operation, ['font_size', 'fontSize']),
        margin: num(operation, ['margin']),
        startNumber: num(operation, ['start_number', 'startNumber']),
        ...(position ? { position } : {}),
        opacity: num(operation, ['opacity']),
        color: str(operation, ['color']) || undefined,
        fontPath: resolveFontPath(operation, options),
      });
      referencePage = firstPageOf(pages);
      detail = 'page numbers';
      break;
    }
    case 'set_metadata': {
      const patch: Record<string, unknown> = {};
      for (const key of ['title', 'author', 'subject']) {
        if (typeof operation[key] === 'string') patch[key] = operation[key];
      }
      const keywords = parseKeywords(operation['keywords']);
      if (keywords !== undefined) patch['keywords'] = keywords;
      resultBuffer = await updatePdfMetadataBuffer(buffer, patch);
      referencePage = 1;
      detail = 'metadata';
      break;
    }
    case 'text_overlay':
    case 'text': {
      const hasPagesProp =
        operation['pages'] !== undefined && operation['pages'] !== '';
      const page = hasPagesProp
        ? undefined
        : (num(operation, ['page'], 1) ?? 1);
      if (page !== undefined) {
        await resolvePages([page], totalPages, false);
      }
      const pages = hasPagesProp
        ? await resolvePages(operation['pages'], totalPages, false)
        : undefined;
      resultBuffer = await addPdfTextOverlayBuffer(buffer, {
        text: str(operation, ['text']),
        ...(page !== undefined ? { page } : {}),
        ...(pages !== undefined ? { pages } : {}),
        x: num(operation, ['x'], 72),
        y: num(operation, ['y'], 72),
        fontSize: num(operation, ['font_size', 'fontSize'], 14),
        color: str(operation, ['color']) || undefined,
        opacity: num(operation, ['opacity'], 1),
        rotation: num(operation, ['rotation'], 0),
        fontPath: resolveFontPath(operation, options),
        bold: bool(operation, ['bold'], false),
        textShadow: bool(operation, ['text_shadow', 'textShadow'], false),
        textStroke: bool(operation, ['text_stroke', 'textStroke'], false),
        textShadowColor:
          str(operation, ['text_shadow_color', 'textShadowColor']) || undefined,
        textShadowOffset: num(operation, [
          'text_shadow_offset',
          'textShadowOffset',
        ]),
        textShadowAngle: num(operation, [
          'text_shadow_angle',
          'textShadowAngle',
        ]),
        textStrokeColor:
          str(operation, ['text_stroke_color', 'textStrokeColor']) || undefined,
        textStrokeWidth: num(operation, [
          'text_stroke_width',
          'textStrokeWidth',
        ]),
        gradientStartColor:
          str(operation, ['gradient_start_color', 'gradientStartColor']) ||
          undefined,
        gradientEndColor:
          str(operation, ['gradient_end_color', 'gradientEndColor']) ||
          undefined,
      });
      referencePage = hasPagesProp ? firstPageOf(pages) : page;
      detail = 'text overlay';
      break;
    }
    case 'image_overlay':
    case 'image': {
      const imagePath = assertAllowedPath(
        str(operation, ['image_path', 'imagePath']),
        options,
        'image_path'
      );
      const hasPagesProp =
        operation['pages'] !== undefined && operation['pages'] !== '';
      const page = hasPagesProp
        ? undefined
        : (num(operation, ['page'], 1) ?? 1);
      if (page !== undefined) {
        await resolvePages([page], totalPages, false);
      }
      const pages = hasPagesProp
        ? await resolvePages(operation['pages'], totalPages, false)
        : undefined;
      const rawWidth = num(operation, ['width']);
      const rawHeight = num(operation, ['height']);
      resultBuffer = await addPdfImageOverlayBuffer(buffer, {
        imagePath,
        ...(page !== undefined ? { page } : {}),
        ...(pages !== undefined ? { pages } : {}),
        x: num(operation, ['x'], 72),
        y: num(operation, ['y'], 72),
        width: rawWidth,
        height: rawHeight,
        opacity: num(operation, ['opacity'], 1),
        rotation: num(operation, ['rotation'], 0),
      });
      referencePage = hasPagesProp ? firstPageOf(pages) : page;
      if (rawWidth === undefined || rawHeight === undefined) {
        const resolvedPage = hasPagesProp ? firstPageOf(pages) : (page ?? 1);
        const size = await computePdfImageOverlaySize(buffer, {
          imagePath,
          page: resolvedPage,
          ...(rawWidth !== undefined ? { width: rawWidth } : {}),
          ...(rawHeight !== undefined ? { height: rawHeight } : {}),
        });
        normalizedOperation = {
          ...operation,
          width: Math.round(size.width * 100) / 100,
          height: Math.round(size.height * 100) / 100,
        };
      }
      detail = 'image overlay';
      break;
    }
    case 'fill_form':
    case 'form_fill': {
      const rawFields = pick(operation, ['fields', 'props']);
      if (
        !rawFields ||
        typeof rawFields !== 'object' ||
        Array.isArray(rawFields)
      ) {
        throw new PdfPageOperationError(
          'INVALID_ARGUMENT',
          'fill_form 需要 fields 对象（字段名 → 值）'
        );
      }
      const fields: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(
        rawFields as Record<string, unknown>
      )) {
        if (value !== undefined && value !== null) fields[key] = value;
      }
      if (Object.keys(fields).length === 0) {
        throw new PdfPageOperationError(
          'INVALID_ARGUMENT',
          'fill_form 需要至少一个字段值'
        );
      }
      resultBuffer = await fillPdfFormBuffer(
        buffer,
        fields,
        bool(operation, ['flatten'], false)
      );
      const filledFields = await getPdfFormFieldsBuffer(resultBuffer);
      for (const name of Object.keys(fields)) {
        const pageIndex = filledFields.find((item) => item.name === name)
          ?.widgets?.[0]?.pageIndex;
        if (typeof pageIndex === 'number') {
          referencePage = pageIndex + 1;
          break;
        }
      }
      referencePage ??= 1;
      detail = 'fill form';
      break;
    }
    case 'stamp': {
      const hasPagesProp =
        operation['pages'] !== undefined && operation['pages'] !== '';
      const page = hasPagesProp
        ? undefined
        : (num(operation, ['page'], 1) ?? 1);
      if (page !== undefined) {
        await resolvePages([page], totalPages, false);
      }
      const pages = hasPagesProp
        ? await resolvePages(operation['pages'], totalPages, true)
        : undefined;
      resultBuffer = await addPdfStampBuffer(buffer, {
        text: str(operation, ['text']),
        ...(page !== undefined ? { page } : {}),
        ...(pages !== undefined ? { pages } : {}),
        x: num(operation, ['x'], 72),
        y: num(operation, ['y'], 72),
        width: num(operation, ['width']),
        height: num(operation, ['height']),
        fontSize: num(operation, ['font_size', 'fontSize'], 18),
        color: str(operation, ['color']) || undefined,
        opacity: num(operation, ['opacity'], 1),
        rotation: num(operation, ['rotation'], 0),
        fontPath: resolveFontPath(operation, options),
        borderWidth: num(operation, ['border_width', 'borderWidth']),
        borderColor:
          str(operation, ['border_color', 'borderColor']) || undefined,
        fillColor: str(operation, ['fill_color', 'fillColor']) || undefined,
        bold: bool(operation, ['bold'], false),
        textShadow: bool(operation, ['text_shadow', 'textShadow'], false),
        textStroke: bool(operation, ['text_stroke', 'textStroke'], false),
        textShadowColor:
          str(operation, ['text_shadow_color', 'textShadowColor']) || undefined,
        textShadowOffset: num(operation, [
          'text_shadow_offset',
          'textShadowOffset',
        ]),
        textShadowAngle: num(operation, [
          'text_shadow_angle',
          'textShadowAngle',
        ]),
        textStrokeColor:
          str(operation, ['text_stroke_color', 'textStrokeColor']) || undefined,
        textStrokeWidth: num(operation, [
          'text_stroke_width',
          'textStrokeWidth',
        ]),
        gradientStartColor:
          str(operation, ['gradient_start_color', 'gradientStartColor']) ||
          undefined,
        gradientEndColor:
          str(operation, ['gradient_end_color', 'gradientEndColor']) ||
          undefined,
        borderRadius: num(operation, ['border_radius', 'borderRadius']),
        borderStyle: (() => {
          const raw = str(operation, ['border_style', 'borderStyle']);
          if (!raw) return undefined;
          if (raw !== 'solid' && raw !== 'dashed' && raw !== 'dotted') {
            throw new PdfPageOperationError(
              'INVALID_ARGUMENT',
              `印章 border_style 仅支持 solid/dashed/dotted（收到 ${raw}）`
            );
          }
          return raw;
        })(),
        textAlign: (() => {
          const raw = str(operation, ['text_align', 'textAlign']);
          if (!raw) return undefined;
          if (raw !== 'left' && raw !== 'center' && raw !== 'right') {
            throw new PdfPageOperationError(
              'INVALID_ARGUMENT',
              `印章 text_align 仅支持 left/center/right（收到 ${raw}）`
            );
          }
          return raw;
        })(),
      });
      referencePage = hasPagesProp ? firstPageOf(pages) : page;
      detail = 'stamp';
      break;
    }
    case 'annotation':
    case 'annotate': {
      const hasPagesProp =
        operation['pages'] !== undefined && operation['pages'] !== '';
      const page = hasPagesProp
        ? undefined
        : (num(operation, ['page'], 1) ?? 1);
      if (page !== undefined) {
        await resolvePages([page], totalPages, false);
      }
      const pages = hasPagesProp
        ? await resolvePages(operation['pages'], totalPages, true)
        : undefined;
      const rawType = str(operation, ['annotation_type', 'type', 'kind']);
      if (rawType && rawType !== 'highlight' && rawType !== 'note') {
        throw new PdfPageOperationError(
          'INVALID_ARGUMENT',
          `annotation_type 仅支持 highlight 或 note（收到 ${rawType}）`
        );
      }
      resultBuffer = await addPdfAnnotationBuffer(buffer, {
        type: (rawType || 'highlight') as 'highlight' | 'note',
        ...(page !== undefined ? { page } : {}),
        ...(pages !== undefined ? { pages } : {}),
        x: num(operation, ['x'], 72),
        y: num(operation, ['y'], 72),
        width: num(operation, ['width']),
        height: num(operation, ['height']),
        color: str(operation, ['color']) || undefined,
        opacity: num(operation, ['opacity']),
        text: str(operation, ['text']),
        fontSize: num(operation, ['font_size', 'fontSize']),
        fontPath: resolveFontPath(operation, options),
        bold: bool(operation, ['bold'], false),
        textShadow: bool(operation, ['text_shadow', 'textShadow'], false),
        textStroke: bool(operation, ['text_stroke', 'textStroke'], false),
        textShadowColor:
          str(operation, ['text_shadow_color', 'textShadowColor']) || undefined,
        textShadowOffset: num(operation, [
          'text_shadow_offset',
          'textShadowOffset',
        ]),
        textShadowAngle: num(operation, [
          'text_shadow_angle',
          'textShadowAngle',
        ]),
        textStrokeColor:
          str(operation, ['text_stroke_color', 'textStrokeColor']) || undefined,
        textStrokeWidth: num(operation, [
          'text_stroke_width',
          'textStrokeWidth',
        ]),
        gradientStartColor:
          str(operation, ['gradient_start_color', 'gradientStartColor']) ||
          undefined,
        gradientEndColor:
          str(operation, ['gradient_end_color', 'gradientEndColor']) ||
          undefined,
      });
      referencePage = hasPagesProp ? firstPageOf(pages) : page;
      detail = 'annotation';
      break;
    }
    case 'merge': {
      const rawList = Array.isArray(operation['source_filepaths'])
        ? operation['source_filepaths']
        : Array.isArray(operation['filepaths'])
          ? operation['filepaths']
          : [];
      const primary = options.primaryFilePath
        ? resolve(options.primaryFilePath)
        : undefined;
      const extraPaths = rawList
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter(Boolean)
        .map((item) => resolve(item))
        .filter((item) => !primary || item !== primary);
      if (extraPaths.length === 0) {
        throw new PdfPageOperationError(
          'INVALID_ARGUMENT',
          'merge 需要至少一个其他 PDF 文件（source_filepaths 或 filepaths）'
        );
      }
      const extraBuffers = extraPaths.map((extraPath) => {
        assertAllowedPath(extraPath, options, 'filepaths');
        return readFileSync(extraPath);
      });
      resultBuffer = await mergePdfBuffers([buffer, ...extraBuffers]);
      referencePage = 1;
      detail = 'merge';
      break;
    }
    case 'split':
      throw new PdfPageOperationError(
        'INVALID_ARGUMENT',
        'split 会生成多个文件，暂不支持共享草稿单文件会话；请使用 extract_pages 提取所需页面'
      );
    default:
      throw new PdfPageOperationError(
        'INVALID_ARGUMENT',
        `不支持的 PDF 编辑操作：${action}`
      );
  }

  const pageCount = await getPdfPageCount(resultBuffer);
  return {
    buffer: resultBuffer,
    summary: `PDF ${detail} 已应用到草稿（${totalPages} → ${pageCount} 页）`,
    pageCount,
    ...(referencePage !== undefined ? { referencePage } : {}),
    ...(normalizedOperation ? { normalizedOperation } : {}),
  };
}
