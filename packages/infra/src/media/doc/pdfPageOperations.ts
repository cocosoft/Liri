// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * PDF 页面级操作（2026-12-25）：基于 pdf-lib 的矢量页复制/整理。
 * - 复制原页对象（字体、内容流、资源保留），输出文字可选中（替代 JPEG 栅格组装）；
 * - 提供切片 / 合并 / 旋转 / 重排 / 删除页；页码 1-based；
 * - 加密/损坏/越界一律抛结构化 `PdfPageOperationError`，不静默产出空文件。
 */
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { existsSync, readFileSync } from 'node:fs';
import fontkit from '@pdf-lib/fontkit';
import {
  degrees,
  PDFCheckBox,
  PDFDocument,
  PDFDropdown,
  PDFOptionList,
  PDFRadioGroup,
  PDFTextField,
  rgb,
  StandardFonts,
} from 'pdf-lib';
import type { PDFFont } from 'pdf-lib';
import { parsePdfPageSelection } from '../pdf/PdfPageSelection';
import {
  LANG_PROFILES,
  canUseStandardPdfFont,
} from '../../system/i18n/languageProfiles';

export type PdfPageOperationErrorCode =
  | 'PAGE_RANGE_INVALID'
  | 'INVALID_ARGUMENT'
  | 'ENCRYPTED'
  | 'CORRUPT'
  | 'FONT_UNAVAILABLE';

export class PdfPageOperationError extends AppError {
  override code: PdfPageOperationErrorCode;

  constructor(code: PdfPageOperationErrorCode, message: string) {
    super(message, ErrorCategory.OPERATION, ErrorSeverity.MEDIUM, code);
    this.name = 'PdfPageOperationError';
    this.code = code;
  }
}

async function loadPdf(buffer: Buffer): Promise<PDFDocument> {
  try {
    return await PDFDocument.load(buffer, { updateMetadata: false });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/encrypt|password|加密|密码/i.test(message)) {
      throw new PdfPageOperationError(
        'ENCRYPTED',
        `PDF 已加密，无法处理：${message}`
      );
    }
    throw new PdfPageOperationError(
      'CORRUPT',
      `PDF 解析失败（文件可能损坏）：${message}`
    );
  }
}

async function savePdf(doc: PDFDocument): Promise<Buffer> {
  const bytes = await doc.save({ useObjectStreams: false });
  return Buffer.from(bytes);
}

function assertPageRange(
  pages: number[],
  totalPages: number,
  label = '页码'
): void {
  if (pages.length === 0) {
    throw new PdfPageOperationError('INVALID_ARGUMENT', `${label}不能为空`);
  }
  for (const page of pages) {
    if (!Number.isInteger(page) || page < 1 || page > totalPages) {
      throw new PdfPageOperationError(
        'INVALID_ARGUMENT',
        `页码越界：${page}（PDF 共 ${totalPages} 页）`
      );
    }
  }
}

/** 读取 PDF 总页数（失败抛结构化错误） */
export async function getPdfPageCount(buffer: Buffer): Promise<number> {
  const doc = await loadPdf(buffer);
  return doc.getPageCount();
}

/** 读取每页旋转角度（度，供调用方校验/展示） */
export async function getPdfPageRotationAngles(
  buffer: Buffer
): Promise<number[]> {
  const doc = await loadPdf(buffer);
  return Array.from(
    { length: doc.getPageCount() },
    (_, i) => doc.getPage(i).getRotation().angle
  );
}

/**
 * 按页码列表提取页面为新的矢量 PDF（顺序按传入 pages 保留）。
 */
export async function extractPdfPagesBuffer(
  buffer: Buffer,
  pages: number[]
): Promise<Buffer> {
  const src = await loadPdf(buffer);
  const total = src.getPageCount();
  assertPageRange(pages, total);
  const dst = await PDFDocument.create();
  const copied = await dst.copyPages(
    src,
    pages.map((p) => p - 1)
  );
  for (const page of copied) dst.addPage(page);
  return savePdf(dst);
}

/**
 * 按页码范围语法（`1-3` / `1,4,7-9` / `3-` / `all`）切片，返回矢量 PDF 与所选页数。
 */
export async function slicePdfPagesBuffer(
  buffer: Buffer,
  rangeSpec: string
): Promise<{ buffer: Buffer; pageCount: number }> {
  const src = await loadPdf(buffer);
  const total = src.getPageCount();
  const selection = parsePdfPageSelection(rangeSpec, total);
  if (!selection.pages) {
    throw new PdfPageOperationError(
      'PAGE_RANGE_INVALID',
      selection.error ?? '页码范围解析失败'
    );
  }
  const dst = await PDFDocument.create();
  const copied = await dst.copyPages(
    src,
    selection.pages.map((p) => p - 1)
  );
  for (const page of copied) dst.addPage(page);
  return { buffer: await savePdf(dst), pageCount: selection.pages.length };
}

/** 合并多个 PDF（按传入顺序追加全部页面） */
export async function mergePdfBuffers(buffers: Buffer[]): Promise<Buffer> {
  if (buffers.length === 0) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      '至少需要一个 PDF 才能合并'
    );
  }
  const dst = await PDFDocument.create();
  for (const buffer of buffers) {
    const src = await loadPdf(buffer);
    const indices = Array.from({ length: src.getPageCount() }, (_, i) => i);
    const copied = await dst.copyPages(src, indices);
    for (const page of copied) dst.addPage(page);
  }
  return savePdf(dst);
}

/** 旋转指定页（`'all'` 或 1-based 页码列表），angle 为 90 的倍数（可负） */
export async function rotatePdfPagesBuffer(
  buffer: Buffer,
  pages: number[] | 'all',
  angle: number
): Promise<Buffer> {
  if (!Number.isInteger(angle) || angle % 90 !== 0) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      `旋转角度必须为 90 的倍数（收到 ${String(angle)}）`
    );
  }
  const doc = await loadPdf(buffer);
  const total = doc.getPageCount();
  const targets =
    pages === 'all' ? Array.from({ length: total }, (_, i) => i + 1) : pages;
  assertPageRange(targets, total);
  const delta = ((angle % 360) + 360) % 360;
  for (const page of targets) {
    const target = doc.getPage(page - 1);
    const current = target.getRotation().angle;
    target.setRotation(degrees((current + delta) % 360));
  }
  return savePdf(doc);
}

/** 重排全部页面（order 必须是 1..N 的完整排列） */
export async function reorderPdfPagesBuffer(
  buffer: Buffer,
  order: number[]
): Promise<Buffer> {
  const src = await loadPdf(buffer);
  const total = src.getPageCount();
  if (order.length !== total) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      `重排需要提供全部 ${total} 页的顺序（收到 ${order.length} 项）`
    );
  }
  const unique = new Set(order);
  if (unique.size !== total) {
    throw new PdfPageOperationError('INVALID_ARGUMENT', '重排页码存在重复项');
  }
  assertPageRange(order, total, '重排顺序');
  const dst = await PDFDocument.create();
  const copied = await dst.copyPages(
    src,
    order.map((p) => p - 1)
  );
  for (const page of copied) dst.addPage(page);
  return savePdf(dst);
}

/** 删除指定页（至少保留 1 页） */
export async function deletePdfPagesBuffer(
  buffer: Buffer,
  pages: number[]
): Promise<Buffer> {
  const src = await loadPdf(buffer);
  const total = src.getPageCount();
  assertPageRange(pages, total);
  const remove = new Set(pages);
  const keep = Array.from({ length: total }, (_, i) => i + 1).filter(
    (p) => !remove.has(p)
  );
  if (keep.length === 0) {
    throw new PdfPageOperationError('INVALID_ARGUMENT', '不能删除全部页面');
  }
  const dst = await PDFDocument.create();
  const copied = await dst.copyPages(
    src,
    keep.map((p) => p - 1)
  );
  for (const page of copied) dst.addPage(page);
  return savePdf(dst);
}

// ─── 常用编辑：水印 / 页码 / 元数据 ─────────────────────────────

function parseColor(color: string | undefined): ReturnType<typeof rgb> {
  const raw = (color ?? '#808080').trim().replace(/^#/, '');
  const full = /^[0-9a-fA-F]{3}$/.test(raw)
    ? raw
        .split('')
        .map((ch) => ch + ch)
        .join('')
    : raw;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      `颜色格式非法：${String(color)}（需 #RRGGBB 或 #RGB）`
    );
  }
  return rgb(
    Number.parseInt(full.slice(0, 2), 16) / 255,
    Number.parseInt(full.slice(2, 4), 16) / 255,
    Number.parseInt(full.slice(4, 6), 16) / 255
  );
}

function resolveTargetPages(
  doc: PDFDocument,
  pages?: number[] | 'all'
): number[] {
  const total = doc.getPageCount();
  if (total === 0) {
    throw new PdfPageOperationError('INVALID_ARGUMENT', 'PDF 没有任何页面');
  }
  if (pages === undefined || pages === 'all') {
    return Array.from({ length: total }, (_, index) => index + 1);
  }
  if (!Array.isArray(pages) || pages.length === 0) {
    throw new PdfPageOperationError('INVALID_ARGUMENT', '页码不能为空');
  }
  const unique = Array.from(new Set(pages)).sort((a, b) => a - b);
  assertPageRange(unique, total);
  return unique;
}

async function loadOverlayFont(
  doc: PDFDocument,
  text: string,
  fontPath?: string
): Promise<PDFFont> {
  if (!fontPath && canUseStandardPdfFont(text)) {
    return doc.embedFont(StandardFonts.Helvetica);
  }
  const candidates: string[] = [];
  if (fontPath) {
    candidates.push(fontPath);
  } else {
    for (const profile of Object.values(LANG_PROFILES)) {
      for (const candidate of profile.pdfFonts ?? []) {
        candidates.push(candidate.path);
      }
    }
  }
  let lastError = '';
  doc.registerFontkit(fontkit);
  for (const candidate of candidates) {
    if (!existsSync(candidate)) {
      lastError = `字体文件不存在：${candidate}`;
      continue;
    }
    if (candidate.toLowerCase().endsWith('.ttc')) {
      lastError = `不支持 TTC 字体集合：${candidate}`;
      continue;
    }
    try {
      const fontBytes = readFileSync(candidate);
      const probe = fontkit.create(fontBytes);
      const missingGlyph = Array.from(new Set(text)).some((ch) => {
        const codePoint = ch.codePointAt(0);
        return (
          codePoint !== undefined && !probe.hasGlyphForCodePoint(codePoint)
        );
      });
      if (missingGlyph) {
        lastError = `字体不含所需字形：${candidate}`;
        continue;
      }
      return await doc.embedFont(fontBytes, { subset: true });
    } catch (err) {
      // @ignore-catch — 记录 lastError 后尝试下一字体候选；全部失败时抛 FONT_UNAVAILABLE 携带原因
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  throw new PdfPageOperationError(
    'FONT_UNAVAILABLE',
    `文本包含非 WinAnsi 字符，且未找到可用字体${lastError ? `（${lastError}）` : ''}`
  );
}

function validateFontSize(
  fontSize: number | undefined,
  fallback: number
): number {
  const value = fontSize ?? fallback;
  if (!Number.isFinite(value) || value <= 0 || value > 500) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      `font_size 必须是 (0, 500] 的数值（收到 ${String(fontSize)}）`
    );
  }
  return value;
}

function validateOpacity(
  opacity: number | undefined,
  fallback: number
): number {
  const value = opacity ?? fallback;
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      `opacity 必须在 0–1 之间（收到 ${String(opacity)}）`
    );
  }
  return value;
}

export interface PdfWatermarkOptions {
  text: string;
  pages?: number[] | 'all';
  fontSize?: number;
  opacity?: number;
  /** 旋转角度（度），默认 45 */
  rotation?: number;
  /** #RRGGBB / #RGB，默认 #808080 */
  color?: string;
  /** 可选字体文件路径（默认按 WinAnsi / 系统 CJK 字体探测） */
  fontPath?: string;
}

/** 为指定页添加居中文字水印（矢量文字叠加，不改变原页面内容）。 */
export async function addPdfWatermarkBuffer(
  buffer: Buffer,
  options: PdfWatermarkOptions
): Promise<Buffer> {
  const text = options.text.trim();
  if (!text) {
    throw new PdfPageOperationError('INVALID_ARGUMENT', '水印文本不能为空');
  }
  const fontSize = validateFontSize(options.fontSize, 48);
  const opacity = validateOpacity(options.opacity, 0.15);
  const rotation = options.rotation ?? 45;
  if (!Number.isFinite(rotation)) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      'rotation 必须是数值（度）'
    );
  }
  const color = parseColor(options.color);
  const doc = await loadPdf(buffer);
  const targets = resolveTargetPages(doc, options.pages);
  const font = await loadOverlayFont(doc, text, options.fontPath);
  const textWidth = font.widthOfTextAtSize(text, fontSize);
  const textHeight = font.heightAtSize(fontSize, { descender: false });
  const rad = (rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  for (const pageNumber of targets) {
    const page = doc.getPage(pageNumber - 1);
    const { width, height } = page.getSize();
    const x = width / 2 - ((textWidth / 2) * cos - (textHeight / 2) * sin);
    const y = height / 2 - ((textWidth / 2) * sin + (textHeight / 2) * cos);
    page.drawText(text, {
      x,
      y,
      size: fontSize,
      font,
      color,
      opacity,
      rotate: degrees(rotation),
    });
  }
  return savePdf(doc);
}

export type PdfPageNumberPosition =
  | 'bottom-center'
  | 'bottom-right'
  | 'bottom-left'
  | 'top-center'
  | 'top-right'
  | 'top-left';

export interface PdfPageNumbersOptions {
  pages?: number[] | 'all';
  /** 支持 {page} / {n} 与 {total} / {N} 占位符，默认 `{page} / {total}` */
  format?: string;
  fontSize?: number;
  margin?: number;
  startNumber?: number;
  position?: PdfPageNumberPosition;
  opacity?: number;
  color?: string;
  fontPath?: string;
}

const PAGE_NUMBER_POSITIONS: ReadonlySet<string> =
  new Set<PdfPageNumberPosition>([
    'bottom-center',
    'bottom-right',
    'bottom-left',
    'top-center',
    'top-right',
    'top-left',
  ]);

function formatPageNumber(
  template: string,
  pageNumber: number,
  total: number
): string {
  return template
    .replace(/\{page\}|\{n\}/g, String(pageNumber))
    .replace(/\{total\}|\{N\}/g, String(total));
}

function placePageNumber(
  pageWidth: number,
  pageHeight: number,
  textWidth: number,
  textHeight: number,
  margin: number,
  position: PdfPageNumberPosition
): { x: number; y: number } {
  const [vertical, horizontal] = position.split('-') as [
    'top' | 'bottom',
    'left' | 'center' | 'right',
  ];
  const rawX =
    horizontal === 'left'
      ? margin
      : horizontal === 'right'
        ? pageWidth - margin - textWidth
        : (pageWidth - textWidth) / 2;
  const rawY = vertical === 'top' ? pageHeight - margin - textHeight : margin;
  const x =
    pageWidth >= textWidth
      ? Math.min(Math.max(0, rawX), pageWidth - textWidth)
      : 0;
  const y =
    pageHeight >= textHeight
      ? Math.min(Math.max(0, rawY), pageHeight - textHeight)
      : 0;
  return { x, y };
}

/** 为指定页添加页码文本（支持自定义格式、位置、起始编号）。 */
export async function addPdfPageNumbersBuffer(
  buffer: Buffer,
  options: PdfPageNumbersOptions = {}
): Promise<Buffer> {
  const format = options.format?.trim() || '{page} / {total}';
  const fontSize = validateFontSize(options.fontSize, 10);
  const opacity = validateOpacity(options.opacity, 1);
  const margin = options.margin ?? 24;
  if (!Number.isFinite(margin) || margin < 0) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      `margin 必须是非负数值（收到 ${String(options.margin)}）`
    );
  }
  const startNumber = options.startNumber ?? 1;
  if (!Number.isInteger(startNumber) || startNumber < 0) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      `start_number 必须是非负整数（收到 ${String(options.startNumber)}）`
    );
  }
  const position = options.position ?? 'bottom-center';
  if (!PAGE_NUMBER_POSITIONS.has(position)) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      `position 非法：${String(position)}`
    );
  }
  const color = parseColor(options.color ?? '#333333');
  const doc = await loadPdf(buffer);
  const targets = resolveTargetPages(doc, options.pages);
  const total = doc.getPageCount();
  const font = await loadOverlayFont(doc, format, options.fontPath);
  const textHeight = font.heightAtSize(fontSize, { descender: false });
  targets.forEach((pageNumber, index) => {
    const label = formatPageNumber(format, startNumber + index, total);
    const page = doc.getPage(pageNumber - 1);
    const { width, height } = page.getSize();
    const textWidth = font.widthOfTextAtSize(label, fontSize);
    const { x, y } = placePageNumber(
      width,
      height,
      textWidth,
      textHeight,
      margin,
      position
    );
    page.drawText(label, {
      x,
      y,
      size: fontSize,
      font,
      color,
      opacity,
    });
  });
  return savePdf(doc);
}

export interface PdfTextOverlayOptions {
  text: string;
  page?: number;
  pages?: number[] | 'all';
  /** PDF 坐标（pt，左下角原点）；缺省左上角附近 */
  x?: number;
  y?: number;
  fontSize?: number;
  color?: string;
  opacity?: number;
  rotation?: number;
  fontPath?: string;
  bold?: boolean;
  textShadow?: boolean;
  textStroke?: boolean;
  textShadowColor?: string;
  textShadowOffset?: number;
  textShadowAngle?: number;
  textStrokeColor?: string;
  textStrokeWidth?: number;
}

/** 在指定页的坐标位置叠加一段文字（矢量文字，不修改原页面内容流）。 */
export async function addPdfTextOverlayBuffer(
  buffer: Buffer,
  options: PdfTextOverlayOptions
): Promise<Buffer> {
  const text = (options.text ?? '').trim();
  if (!text) {
    throw new PdfPageOperationError('INVALID_ARGUMENT', '叠加文字不能为空');
  }
  const fontSize = validateFontSize(options.fontSize, 14);
  const opacity = validateOpacity(options.opacity, 1);
  const color = parseColor(options.color ?? '#111111');
  const rotation = options.rotation ?? 0;
  if (!Number.isFinite(rotation)) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      'rotation 必须是数值（度）'
    );
  }
  const x = options.x ?? 72;
  const y = options.y ?? 72;
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      'x/y 必须是数值坐标（pt）'
    );
  }
  const doc = await loadPdf(buffer);
  const total = doc.getPageCount();
  const targets =
    options.pages !== undefined
      ? resolveTargetPages(doc, options.pages)
      : resolveTargetPages(doc, [options.page ?? 1]);
  if (total <= 0) {
    throw new PdfPageOperationError('INVALID_ARGUMENT', 'PDF 没有任何页面');
  }
  const font = await loadOverlayFont(doc, text, options.fontPath);
  const boldOffset = Math.max(0.2, fontSize * 0.03);
  const shadowOffset = validateShadowOffset(options.textShadowOffset, fontSize);
  const shadowVector = resolveShadowVector(
    shadowOffset,
    options.textShadowAngle
  );
  const shadowColor = parseColor(options.textShadowColor ?? '#000000');
  const strokeOffset = validateStrokeWidth(options.textStrokeWidth, fontSize);
  const strokeColor = parseColor(options.textStrokeColor ?? '#000000');
  const strokeDirections: Array<[number, number]> = [
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1],
  ];
  for (const pageNumber of targets) {
    const page = doc.getPage(pageNumber - 1);
    const textOptions = {
      x,
      y,
      size: fontSize,
      font,
      color,
      opacity,
      rotate: degrees(rotation),
    };
    if (options.textStroke) {
      for (const [ox, oy] of strokeDirections) {
        page.drawText(text, {
          ...textOptions,
          x: x + ox * strokeOffset,
          y: y + oy * strokeOffset,
          color: strokeColor,
          opacity: Math.min(1, opacity * 0.85),
        });
      }
    }
    if (options.textShadow) {
      page.drawText(text, {
        ...textOptions,
        x: x + shadowVector.dx,
        y: y + shadowVector.dy,
        color: shadowColor,
        opacity: Math.min(1, opacity * 0.35),
      });
    }
    page.drawText(text, textOptions);
    if (options.bold) {
      page.drawText(text, { ...textOptions, x: x + boldOffset });
    }
  }
  return savePdf(doc);
}

export interface PdfImageOverlayOptions {
  imagePath: string;
  page?: number;
  pages?: number[] | 'all';
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  opacity?: number;
  rotation?: number;
}

/** 在指定页叠加一张 PNG/JPEG 图片；可指定位置与宽高（pt）。 */
/**
 * 计算图片叠加未显式指定宽高时的最终绘制尺寸（与 addPdfImageOverlayBuffer 保持同一规则）。
 */
export async function computePdfImageOverlaySize(
  buffer: Buffer,
  options: {
    imagePath: string;
    page?: number;
    width?: number;
    height?: number;
  }
): Promise<{ width: number; height: number }> {
  const imagePath = (options.imagePath ?? '').trim();
  const lower = imagePath.toLowerCase();
  if (!existsSync(imagePath)) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      `图片文件不存在：${imagePath}`
    );
  }
  if (
    !lower.endsWith('.png') &&
    !lower.endsWith('.jpg') &&
    !lower.endsWith('.jpeg')
  ) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      '图片叠加仅支持 PNG / JPEG'
    );
  }
  const doc = await loadPdf(buffer);
  const imageBytes = readFileSync(imagePath);
  const embedded = lower.endsWith('.png')
    ? await doc.embedPng(imageBytes)
    : await doc.embedJpg(imageBytes);
  let width = options.width;
  let height = options.height;
  if (width !== undefined && height !== undefined) {
    return { width, height };
  }
  if (width === undefined && height === undefined) {
    const page = doc.getPage(Math.max(1, options.page ?? 1) - 1);
    const pageSize = page.getSize();
    const maxWidth = Math.max(24, pageSize.width * 0.5);
    const maxHeight = Math.max(24, pageSize.height * 0.5);
    const scale = Math.min(
      1,
      maxWidth / embedded.width,
      maxHeight / embedded.height
    );
    return {
      width: embedded.width * scale,
      height: embedded.height * scale,
    };
  }
  if (width !== undefined) {
    return {
      width,
      height: width * (embedded.height / embedded.width),
    };
  }
  const resolvedHeight = height!;
  return {
    width: resolvedHeight * (embedded.width / embedded.height),
    height: resolvedHeight,
  };
}

export async function addPdfImageOverlayBuffer(
  buffer: Buffer,
  options: PdfImageOverlayOptions
): Promise<Buffer> {
  const imagePath = (options.imagePath ?? '').trim();
  if (!imagePath) {
    throw new PdfPageOperationError('INVALID_ARGUMENT', 'image_path 不能为空');
  }
  if (!existsSync(imagePath)) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      `图片文件不存在：${imagePath}`
    );
  }
  const lower = imagePath.toLowerCase();
  if (
    !lower.endsWith('.png') &&
    !lower.endsWith('.jpg') &&
    !lower.endsWith('.jpeg')
  ) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      '图片叠加仅支持 PNG / JPEG'
    );
  }
  const opacity = validateOpacity(options.opacity, 1);
  const rotation = options.rotation ?? 0;
  if (!Number.isFinite(rotation)) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      'rotation 必须是数值角度'
    );
  }
  const x = options.x ?? 72;
  const y = options.y ?? 72;
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      'x/y 必须是数值坐标（pt）'
    );
  }
  const doc = await loadPdf(buffer);
  const imageBytes = readFileSync(imagePath);
  const embedded = lower.endsWith('.png')
    ? await doc.embedPng(imageBytes)
    : await doc.embedJpg(imageBytes);
  const validateDim = (value: number | undefined, label: string) => {
    if (value === undefined) return;
    if (!Number.isFinite(value) || value <= 0) {
      throw new PdfPageOperationError(
        'INVALID_ARGUMENT',
        `${label} 必须是正数（pt）`
      );
    }
  };
  validateDim(options.width, 'width');
  validateDim(options.height, 'height');
  const targets =
    options.pages !== undefined
      ? resolveTargetPages(doc, options.pages)
      : resolveTargetPages(doc, [options.page ?? 1]);
  for (const pageNumber of targets) {
    const page = doc.getPage(pageNumber - 1);
    let width = options.width;
    let height = options.height;
    if (width === undefined && height === undefined) {
      const pageSize = page.getSize();
      const maxWidth = Math.max(24, pageSize.width * 0.5);
      const maxHeight = Math.max(24, pageSize.height * 0.5);
      const scale = Math.min(
        1,
        maxWidth / embedded.width,
        maxHeight / embedded.height
      );
      width = embedded.width * scale;
      height = embedded.height * scale;
    } else if (width !== undefined && height === undefined) {
      height = width * (embedded.height / embedded.width);
    } else if (height !== undefined && width === undefined) {
      width = height * (embedded.width / embedded.height);
    }
    page.drawImage(embedded, {
      x,
      y,
      width: width!,
      height: height!,
      opacity,
      ...(rotation ? { rotate: degrees(rotation) } : {}),
    });
  }
  return savePdf(doc);
}

/**
 * 填写 PDF 已有 AcroForm 文本字段（仅对已存在字段赋值；未找到字段时报错）。
 * flatten=true 时将表单值压平进页面内容（不可再编辑）。
 */
export type PdfFormFieldValue =
  | string
  | number
  | boolean
  | string[]
  | null
  | undefined;

function normalizeCheckboxValue(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (Array.isArray(value)) {
    return value.some((item) => normalizeCheckboxValue(item));
  }
  if (typeof value === 'string') {
    return /^(?:true|1|yes|on|checked)$/i.test(value.trim());
  }
  return false;
}

function normalizeStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => String(item).trim())
      .filter((item) => item.length > 0);
  }
  if (value === undefined || value === null) return [];
  const text = String(value).trim();
  return text ? [text] : [];
}

/**
 * 填写 PDF 已有 AcroForm 字段（文本/复选框/下拉/单选/多选列表）。
 * flatten=true 时将表单值压平进页面内容（不可再编辑）。
 */
export async function fillPdfFormBuffer(
  buffer: Buffer,
  fields: Record<string, unknown>,
  flatten = false
): Promise<Buffer> {
  const entries = Object.entries(fields ?? {});
  if (entries.length === 0) {
    throw new PdfPageOperationError('INVALID_ARGUMENT', 'fields 不能为空');
  }
  const doc = await loadPdf(buffer);
  const form = doc.getForm();
  const available = new Set(form.getFields().map((field) => field.getName()));
  for (const [name, value] of entries) {
    if (!available.has(name)) {
      throw new PdfPageOperationError(
        'INVALID_ARGUMENT',
        `PDF 表单不存在字段：${name}`
      );
    }
    const targetField = form.getField(name);
    if (targetField.isReadOnly()) {
      throw new PdfPageOperationError(
        'INVALID_ARGUMENT',
        `PDF 表单字段为只读，无法填写：${name}`
      );
    }
    try {
      const field = targetField;
      if (field instanceof PDFTextField) {
        field.setText(
          value === undefined || value === null ? '' : String(value)
        );
      } else if (field instanceof PDFCheckBox) {
        if (normalizeCheckboxValue(value)) field.check();
        else field.uncheck();
      } else if (field instanceof PDFDropdown) {
        const selected = normalizeStringList(value);
        if (selected.length === 0) field.clear();
        else field.select(selected);
      } else if (field instanceof PDFRadioGroup) {
        const selected = normalizeStringList(value);
        if (selected.length === 0) field.clear();
        else field.select(selected[0]!);
      } else if (field instanceof PDFOptionList) {
        const selected = normalizeStringList(value);
        if (selected.length === 0) field.clear();
        else field.select(selected);
      } else {
        throw new PdfPageOperationError(
          'INVALID_ARGUMENT',
          `不支持填写的表单字段类型：${name}`
        );
      }
    } catch (err) {
      if (err instanceof PdfPageOperationError) throw err;
      throw new PdfPageOperationError(
        'INVALID_ARGUMENT',
        `填写表单字段 ${name} 失败：${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  if (flatten) {
    const missing: string[] = [];
    for (const field of form.getFields()) {
      if (!field.isRequired()) continue;
      let filled = true;
      if (field instanceof PDFTextField) {
        filled = Boolean(field.getText()?.trim());
      } else if (field instanceof PDFCheckBox) {
        filled = field.isChecked();
      } else if (field instanceof PDFDropdown) {
        filled = field.getSelected().length > 0;
      } else if (field instanceof PDFRadioGroup) {
        filled = Boolean(field.getSelected());
      } else if (field instanceof PDFOptionList) {
        filled = field.getSelected().length > 0;
      }
      if (!filled) missing.push(field.getName());
    }
    if (missing.length > 0) {
      throw new PdfPageOperationError(
        'INVALID_ARGUMENT',
        `必填表单字段未填写：${missing.join(', ')}`
      );
    }
    form.flatten();
  }
  return savePdf(doc);
}

export interface PdfStampOptions {
  text: string;
  page?: number;
  pages?: number[] | 'all';
  /** 印章框左下角坐标（pt） */
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  fontSize?: number;
  color?: string;
  opacity?: number;
  rotation?: number;
  fontPath?: string;
  borderWidth?: number;
  borderColor?: string;
  fillColor?: string;
  bold?: boolean;
  textAlign?: 'left' | 'center' | 'right';
  borderRadius?: number;
  borderStyle?: 'solid' | 'dashed' | 'dotted';
  textShadow?: boolean;
  textStroke?: boolean;
  textShadowColor?: string;
  textShadowOffset?: number;
  textShadowAngle?: number;
  textStrokeColor?: string;
  textStrokeWidth?: number;
}

function validateStrokeWidth(
  value: number | undefined,
  fontSize: number
): number {
  if (value === undefined) return Math.max(0.4, fontSize * 0.04);
  if (!Number.isFinite(value) || value < 0.1 || value > 10) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      'textStrokeWidth 必须是 0.1–10 的数值（pt）'
    );
  }
  return value;
}

function validateShadowOffset(
  value: number | undefined,
  fontSize: number
): number {
  if (value === undefined) return Math.max(0.6, fontSize * 0.06);
  if (!Number.isFinite(value) || value < 0 || value > 100) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      'textShadowOffset 必须是 0–100 的数值（pt）'
    );
  }
  return value;
}

function resolveShadowVector(
  offset: number,
  angle: number | undefined
): { dx: number; dy: number } {
  const resolvedAngle = angle ?? 45;
  if (
    !Number.isFinite(resolvedAngle) ||
    resolvedAngle < 0 ||
    resolvedAngle > 360
  ) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      'textShadowAngle 必须是 0–360 的数值（度）'
    );
  }
  const rad = (resolvedAngle * Math.PI) / 180;
  const scale = Math.SQRT2;
  return {
    dx: offset * Math.cos(rad) * scale,
    dy: -offset * Math.sin(rad) * scale,
  };
}

function roundedRectSvgPath(
  width: number,
  height: number,
  radius: number
): string {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  if (r <= 0) {
    return `M 0 0 L ${width} 0 L ${width} ${-height} L 0 ${-height} Z`;
  }
  return [
    `M ${r} 0`,
    `L ${width - r} 0`,
    `Q ${width} 0 ${width} ${-r}`,
    `L ${width} ${-(height - r)}`,
    `Q ${width} ${-height} ${width - r} ${-height}`,
    `L ${r} ${-height}`,
    `Q 0 ${-height} 0 ${-(height - r)}`,
    `L 0 ${-r}`,
    `Q 0 0 ${r} 0`,
    'Z',
  ].join(' ');
}

/** 在指定页叠加矢量印章框（边框 + 文字，不修改原页面内容流）。 */
export async function addPdfStampBuffer(
  buffer: Buffer,
  options: PdfStampOptions
): Promise<Buffer> {
  const text = (options.text ?? '').trim();
  if (!text) {
    throw new PdfPageOperationError('INVALID_ARGUMENT', '印章文本不能为空');
  }
  const fontSize = validateFontSize(options.fontSize, 18);
  const opacity = validateOpacity(options.opacity, 1);
  const color = parseColor(options.color ?? '#CC0000');
  const rotation = options.rotation ?? 0;
  if (!Number.isFinite(rotation)) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      'rotation 必须是数值（度）'
    );
  }
  const x = options.x ?? 72;
  const y = options.y ?? 72;
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      'x/y 必须是数值坐标（pt）'
    );
  }
  const doc = await loadPdf(buffer);
  const targets =
    options.pages !== undefined
      ? resolveTargetPages(doc, options.pages)
      : resolveTargetPages(doc, [options.page ?? 1]);
  const font = await loadOverlayFont(doc, text, options.fontPath);
  const textWidth = font.widthOfTextAtSize(text, fontSize);
  const textHeight = font.heightAtSize(fontSize);
  const paddingX = Math.max(10, fontSize * 0.5);
  const paddingY = Math.max(8, fontSize * 0.35);
  const width = options.width ?? textWidth + paddingX * 2;
  const height = options.height ?? textHeight + paddingY * 2;
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      '印章 width/height 必须是正数（pt）'
    );
  }
  const borderWidth = options.borderWidth ?? Math.max(1, fontSize * 0.08);
  if (!Number.isFinite(borderWidth) || borderWidth < 0 || borderWidth > 50) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      '印章 borderWidth 必须是 0–50 的数值（pt）'
    );
  }
  const borderColor = options.borderColor
    ? parseColor(options.borderColor)
    : color;
  const fillColor = options.fillColor
    ? parseColor(options.fillColor)
    : undefined;
  const textAlign = options.textAlign ?? 'center';
  if (textAlign !== 'left' && textAlign !== 'center' && textAlign !== 'right') {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      `印章 textAlign 非法：${String(textAlign)}`
    );
  }
  const textXBase =
    textAlign === 'left'
      ? x + paddingX
      : textAlign === 'right'
        ? x + width - textWidth - paddingX
        : x + (width - textWidth) / 2;
  const borderRadius = options.borderRadius ?? 0;
  if (!Number.isFinite(borderRadius) || borderRadius < 0) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      '印章 borderRadius 必须是非负数值（pt）'
    );
  }
  const borderStyle = options.borderStyle ?? 'solid';
  if (
    borderStyle !== 'solid' &&
    borderStyle !== 'dashed' &&
    borderStyle !== 'dotted'
  ) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      `印章 borderStyle 非法：${String(borderStyle)}`
    );
  }
  const borderDashArray =
    borderStyle === 'dashed'
      ? [Math.max(4, fontSize * 0.4), Math.max(3, fontSize * 0.25)]
      : borderStyle === 'dotted'
        ? [Math.max(1, borderWidth), Math.max(2, borderWidth * 1.5)]
        : undefined;
  for (const pageNumber of targets) {
    const page = doc.getPage(pageNumber - 1);
    if (borderRadius > 0) {
      page.drawSvgPath(roundedRectSvgPath(width, height, borderRadius), {
        x,
        y,
        borderColor,
        borderWidth,
        ...(borderDashArray ? { borderDashArray } : {}),
        ...(fillColor ? { color: fillColor } : {}),
        opacity,
        rotate: degrees(rotation),
      });
    } else {
      page.drawRectangle({
        x,
        y,
        width,
        height,
        borderColor,
        borderWidth,
        ...(borderDashArray ? { borderDashArray } : {}),
        ...(fillColor ? { color: fillColor } : {}),
        opacity,
        rotate: degrees(rotation),
      });
    }
    const textX = textXBase;
    const textY = y + (height - textHeight) / 2;
    const textOptions = {
      x: textX,
      y: textY,
      size: fontSize,
      font,
      color,
      opacity,
      rotate: degrees(rotation),
    };
    const shadowOffset = validateShadowOffset(
      options.textShadowOffset,
      fontSize
    );
    const shadowVector = resolveShadowVector(
      shadowOffset,
      options.textShadowAngle
    );
    const shadowColor = parseColor(options.textShadowColor ?? '#000000');
    const strokeOffset = validateStrokeWidth(options.textStrokeWidth, fontSize);
    const strokeColor = parseColor(options.textStrokeColor ?? '#000000');
    if (options.textStroke) {
      for (const [ox, oy] of [
        [-1, 0],
        [1, 0],
        [0, -1],
        [0, 1],
      ] as Array<[number, number]>) {
        page.drawText(text, {
          ...textOptions,
          x: textX + ox * strokeOffset,
          y: textY + oy * strokeOffset,
          color: strokeColor,
          opacity: Math.min(1, opacity * 0.85),
        });
      }
    }
    if (options.textShadow) {
      page.drawText(text, {
        ...textOptions,
        x: textX + shadowVector.dx,
        y: textY + shadowVector.dy,
        color: shadowColor,
        opacity: Math.min(1, opacity * 0.35),
      });
    }
    page.drawText(text, textOptions);
    if (options.bold) {
      page.drawText(text, {
        ...textOptions,
        x: textX + Math.max(0.2, fontSize * 0.03),
      });
    }
  }
  return savePdf(doc);
}

export interface PdfAnnotationOptions {
  /** highlight=半透明高亮矩形；note=便签文本框（需要 text） */
  type?: 'highlight' | 'note';
  page?: number;
  pages?: number[] | 'all';
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  color?: string;
  opacity?: number;
  text?: string;
  fontSize?: number;
  fontPath?: string;
  bold?: boolean;
  textShadow?: boolean;
  textStroke?: boolean;
  textShadowColor?: string;
  textShadowOffset?: number;
  textShadowAngle?: number;
  textStrokeColor?: string;
  textStrokeWidth?: number;
}

/** 在指定页叠加基础批注（高亮矩形或便签文本框）。 */
export async function addPdfAnnotationBuffer(
  buffer: Buffer,
  options: PdfAnnotationOptions
): Promise<Buffer> {
  const type = options.type ?? 'highlight';
  if (type !== 'highlight' && type !== 'note') {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      `annotation_type 非法：${String(type)}`
    );
  }
  const x = options.x ?? 72;
  const y = options.y ?? 72;
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      'x/y 必须是数值坐标（pt）'
    );
  }
  const doc = await loadPdf(buffer);
  const targets =
    options.pages !== undefined
      ? resolveTargetPages(doc, options.pages)
      : resolveTargetPages(doc, [options.page ?? 1]);
  if (type === 'highlight') {
    const width = options.width ?? 200;
    const height = options.height ?? 20;
    if (
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width <= 0 ||
      height <= 0
    ) {
      throw new PdfPageOperationError(
        'INVALID_ARGUMENT',
        '批注 width/height 必须是正数（pt）'
      );
    }
    const color = parseColor(options.color ?? '#FFE066');
    const opacity = validateOpacity(options.opacity, 0.35);
    for (const pageNumber of targets) {
      const page = doc.getPage(pageNumber - 1);
      page.drawRectangle({
        x,
        y,
        width,
        height,
        color,
        opacity,
        borderWidth: 0,
      });
    }
    return savePdf(doc);
  }
  const text = (options.text ?? '').trim();
  if (!text) {
    throw new PdfPageOperationError('INVALID_ARGUMENT', '便签批注需要 text');
  }
  const fontSize = validateFontSize(options.fontSize, 12);
  const opacity = validateOpacity(options.opacity, 0.95);
  const background = parseColor(options.color ?? '#FFF3B0');
  const font = await loadOverlayFont(doc, text, options.fontPath);
  const lines = text.split(/\r?\n/);
  const lineHeight = fontSize * 1.35;
  const maxLineWidth = Math.max(
    ...lines.map((line) => font.widthOfTextAtSize(line, fontSize)),
    0
  );
  const width = options.width ?? Math.max(120, maxLineWidth + 16);
  const height = options.height ?? Math.max(30, lines.length * lineHeight + 12);
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      '批注 width/height 必须是正数（pt）'
    );
  }
  const textColor = parseColor('#111111');
  for (const pageNumber of targets) {
    const page = doc.getPage(pageNumber - 1);
    page.drawRectangle({
      x,
      y,
      width,
      height,
      color: background,
      borderColor: parseColor('#D9B84A'),
      borderWidth: 1,
      opacity,
    });
    const boldOffset = Math.max(0.2, fontSize * 0.03);
    const shadowOffset = validateShadowOffset(
      options.textShadowOffset,
      fontSize
    );
    const shadowVector = resolveShadowVector(
      shadowOffset,
      options.textShadowAngle
    );
    const shadowColor = parseColor(options.textShadowColor ?? '#000000');
    const strokeOffset = validateStrokeWidth(options.textStrokeWidth, fontSize);
    const strokeColor = parseColor(options.textStrokeColor ?? '#000000');
    lines.forEach((line, index) => {
      const lineX = x + 8;
      const lineY = y + height - 8 - fontSize - index * lineHeight;
      const textOptions = {
        x: lineX,
        y: lineY,
        size: fontSize,
        font,
        color: textColor,
        opacity,
      };
      if (options.textStroke) {
        for (const [ox, oy] of [
          [-1, 0],
          [1, 0],
          [0, -1],
          [0, 1],
        ] as Array<[number, number]>) {
          page.drawText(line, {
            ...textOptions,
            x: lineX + ox * strokeOffset,
            y: lineY + oy * strokeOffset,
            color: strokeColor,
            opacity: Math.min(1, opacity * 0.85),
          });
        }
      }
      if (options.textShadow) {
        page.drawText(line, {
          ...textOptions,
          x: lineX + shadowVector.dx,
          y: lineY + shadowVector.dy,
          color: shadowColor,
          opacity: Math.min(1, opacity * 0.35),
        });
      }
      page.drawText(line, textOptions);
      if (options.bold) {
        page.drawText(line, { ...textOptions, x: lineX + boldOffset });
      }
    });
  }
  return savePdf(doc);
}

export interface PdfFormFieldWidget {
  /** 0-based 页下标 */
  pageIndex: number;
  /** PDF 坐标（pt，左下角原点） */
  x: number;
  y: number;
  width: number;
  height: number;
  /** radio/checkbox 控件对应的导出值 */
  option?: string;
}

export interface PdfFormFieldInfo {
  name: string;
  type: 'text' | 'checkbox' | 'dropdown' | 'radio' | 'optionList' | 'other';
  value?: string | boolean | string[];
  /** dropdown / radio / optionList 的候选值 */
  options?: string[];
  /** 字段在页面上的控件矩形（可用于页内叠加输入） */
  widgets?: PdfFormFieldWidget[];
  /** 只读字段不可填写 */
  readOnly?: boolean;
  /** 必填字段（flatten 前校验） */
  required?: boolean;
}

/** 读取 PDF AcroForm 字段清单与当前值（无表单返回空数组）。 */
export async function getPdfFormFieldsBuffer(
  buffer: Buffer
): Promise<PdfFormFieldInfo[]> {
  const doc = await loadPdf(buffer);
  const fields = doc.getForm().getFields();
  const pageIndexByRef = new Map(
    doc.getPages().map((page, index) => [page.ref.toString(), index] as const)
  );
  const widgetsOf = (field: {
    acroField: {
      getWidgets(): Array<{
        P(): unknown;
        getRectangle(): {
          x: number;
          y: number;
          width: number;
          height: number;
        };
      }>;
    };
  }): PdfFormFieldWidget[] => {
    const widgets: PdfFormFieldWidget[] = [];
    for (const widget of field.acroField.getWidgets()) {
      const pageRef = widget.P();
      const pageIndex =
        pageRef && typeof pageRef.toString === 'function'
          ? pageIndexByRef.get(pageRef.toString())
          : undefined;
      if (pageIndex === undefined) continue;
      const rect = widget.getRectangle();
      widgets.push({
        pageIndex,
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
      });
    }
    return widgets;
  };
  return fields
    .map((field): PdfFormFieldInfo => {
      const name = field.getName();
      const widgets = widgetsOf(field);
      const readOnly = field.isReadOnly();
      const required = field.isRequired();
      const withWidgets = <
        T extends Omit<PdfFormFieldInfo, 'widgets' | 'readOnly' | 'required'>,
      >(
        info: T,
        list: PdfFormFieldWidget[] = widgets
      ): T & {
        widgets?: PdfFormFieldWidget[];
        readOnly?: boolean;
        required?: boolean;
      } => ({
        ...info,
        ...(list.length > 0 ? { widgets: list } : {}),
        ...(readOnly ? { readOnly: true } : {}),
        ...(required ? { required: true } : {}),
      });
      if (field instanceof PDFTextField) {
        return withWidgets({
          name,
          type: 'text',
          value: field.getText() ?? '',
        });
      }
      if (field instanceof PDFCheckBox) {
        return withWidgets({
          name,
          type: 'checkbox',
          value: field.isChecked(),
        });
      }
      if (field instanceof PDFDropdown) {
        return withWidgets({
          name,
          type: 'dropdown',
          value: field.getSelected(),
          options: field.getOptions(),
        });
      }
      if (field instanceof PDFRadioGroup) {
        const options = field.getOptions();
        const radioWidgets = widgets.map((widget, index) => ({
          ...widget,
          ...(options[index] ? { option: options[index] } : {}),
        }));
        return withWidgets(
          {
            name,
            type: 'radio',
            value: field.getSelected() ?? '',
            options,
          },
          radioWidgets
        );
      }
      if (field instanceof PDFOptionList) {
        return withWidgets({
          name,
          type: 'optionList',
          value: field.getSelected(),
          options: field.getOptions(),
        });
      }
      return withWidgets({ name, type: 'other' });
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export interface PdfMetadata {
  title?: string;
  author?: string;
  subject?: string;
  keywords?: string[];
}

export interface PdfMetadataPatch {
  title?: string;
  author?: string;
  subject?: string;
  keywords?: string[];
}

/** 读取 PDF 元数据（缺失字段返回 undefined，不伪造默认值）。 */
export async function getPdfMetadata(buffer: Buffer): Promise<PdfMetadata> {
  const doc = await loadPdf(buffer);
  const out: PdfMetadata = {};
  const title = doc.getTitle();
  const author = doc.getAuthor();
  const subject = doc.getSubject();
  const keywords = doc.getKeywords();
  if (title !== undefined) out.title = title;
  if (author !== undefined) out.author = author;
  if (subject !== undefined) out.subject = subject;
  if (keywords !== undefined) {
    out.keywords = keywords
      .split(',')
      .map((keyword) => keyword.trim())
      .filter(Boolean);
  }
  return out;
}

/** 更新 PDF 文档元数据（仅修改传入字段，其余保持不变）。 */
export async function updatePdfMetadataBuffer(
  buffer: Buffer,
  patch: PdfMetadataPatch
): Promise<Buffer> {
  const keys = (['title', 'author', 'subject', 'keywords'] as const).filter(
    (key) => patch[key] !== undefined
  );
  if (keys.length === 0) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      '至少需要提供 title / author / subject / keywords 之一'
    );
  }
  const doc = await loadPdf(buffer);
  if (patch.title !== undefined) doc.setTitle(patch.title);
  if (patch.author !== undefined) doc.setAuthor(patch.author);
  if (patch.subject !== undefined) doc.setSubject(patch.subject);
  if (patch.keywords !== undefined) {
    const normalized = patch.keywords
      .map((keyword) => keyword.trim())
      .filter(Boolean);
    // pdf-lib 的 setKeywords 用空格连接数组项；改为以逗号分隔写入单个字符串，提升跨阅读器互操作性并可无损读回
    doc.setKeywords(normalized.length > 0 ? [normalized.join(', ')] : []);
  }
  return savePdf(doc);
}

// ─── 常用编辑：裁剪 / 插入页面 / 拆分 ─────────────────────────

export interface PdfBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PdfPageBoxGeometry {
  pageNumber: number;
  mediaBox: PdfBox;
  cropBox: PdfBox;
}

function plainBox(box: {
  x: number;
  y: number;
  width: number;
  height: number;
}): PdfBox {
  return { x: box.x, y: box.y, width: box.width, height: box.height };
}

/** 读取每页 MediaBox / CropBox（只读；供裁剪校验与外部展示）。 */
export async function getPdfPageBoxes(
  buffer: Buffer
): Promise<PdfPageBoxGeometry[]> {
  const doc = await loadPdf(buffer);
  return doc.getPages().map((page, index) => ({
    pageNumber: index + 1,
    mediaBox: plainBox(page.getMediaBox()),
    cropBox: plainBox(page.getCropBox()),
  }));
}

export interface PdfCropOptions {
  pages?: number[] | 'all';
  top?: number;
  bottom?: number;
  left?: number;
  right?: number;
}

/** 按边距裁剪指定页（修改 CropBox；MediaBox 与页面内容保持不变）。 */
export async function cropPdfPagesBuffer(
  buffer: Buffer,
  options: PdfCropOptions = {}
): Promise<Buffer> {
  const top = options.top ?? 0;
  const bottom = options.bottom ?? 0;
  const left = options.left ?? 0;
  const right = options.right ?? 0;
  for (const [name, value] of [
    ['top', top],
    ['bottom', bottom],
    ['left', left],
    ['right', right],
  ] as const) {
    if (!Number.isFinite(value) || value < 0) {
      throw new PdfPageOperationError(
        'INVALID_ARGUMENT',
        `${name} 必须是非负数值（收到 ${String(value)}）`
      );
    }
  }
  if (top + bottom + left + right === 0) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      '裁剪至少需要一个大于 0 的边距（top / bottom / left / right）'
    );
  }
  const doc = await loadPdf(buffer);
  const targets = resolveTargetPages(doc, options.pages);
  for (const pageNumber of targets) {
    const page = doc.getPage(pageNumber - 1);
    const crop = page.getCropBox();
    const width = crop.width - left - right;
    const height = crop.height - top - bottom;
    if (width <= 0 || height <= 0) {
      throw new PdfPageOperationError(
        'INVALID_ARGUMENT',
        `裁剪后页面尺寸无效（第 ${pageNumber} 页：${width} x ${height} pt）`
      );
    }
    page.setCropBox(crop.x + left, crop.y + bottom, width, height);
  }
  return savePdf(doc);
}

export interface PdfInsertBlankPagesOptions {
  /** 插入位置：在此页之后插入（1-based）；0 表示插入到开头；默认追加到末尾 */
  afterPage?: number;
  count?: number;
  width?: number;
  height?: number;
}

/** 在指定页后插入空白页（尺寸缺省沿用相邻页）。 */
export async function insertBlankPagesBuffer(
  buffer: Buffer,
  options: PdfInsertBlankPagesOptions = {}
): Promise<Buffer> {
  const doc = await loadPdf(buffer);
  const total = doc.getPageCount();
  const afterPage = options.afterPage ?? total;
  if (!Number.isInteger(afterPage) || afterPage < 0 || afterPage > total) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      `after_page 必须在 0–${total} 之间（收到 ${String(options.afterPage)}）`
    );
  }
  const count = options.count ?? 1;
  if (!Number.isInteger(count) || count < 1 || count > 100) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      `blank_count 必须是 1–100 的整数（收到 ${String(options.count)}）`
    );
  }
  if ((options.width === undefined) !== (options.height === undefined)) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      'width 与 height 需要同时提供或同时省略'
    );
  }
  let width = options.width;
  let height = options.height;
  if (width !== undefined && height !== undefined) {
    if (
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width <= 0 ||
      height <= 0
    ) {
      throw new PdfPageOperationError(
        'INVALID_ARGUMENT',
        `空白页尺寸无效（${String(width)} x ${String(height)}）`
      );
    }
  } else {
    const reference =
      afterPage > 0
        ? doc.getPage(afterPage - 1)
        : total > 0
          ? doc.getPage(0)
          : null;
    if (reference) {
      const size = reference.getSize();
      width = size.width;
      height = size.height;
    } else {
      width = 595;
      height = 842;
    }
  }
  for (let i = 0; i < count; i++) {
    doc.insertPage(afterPage + i, [width, height]);
  }
  return savePdf(doc);
}

/** 复制当前 PDF 内指定页面并插入到指定位置（afterPage 之后；默认追加到末尾）。 */
export async function duplicatePdfPagesBuffer(
  buffer: Buffer,
  pages: number[] | 'all',
  afterPage?: number
): Promise<Buffer> {
  const doc = await loadPdf(buffer);
  const total = doc.getPageCount();
  const targetAfter = afterPage ?? total;
  if (
    !Number.isInteger(targetAfter) ||
    targetAfter < 0 ||
    targetAfter > total
  ) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      `after_page 必须在 0–${total} 之间（收到 ${String(afterPage)}）`
    );
  }
  const sourcePages = resolveTargetPages(doc, pages);
  const copied = await doc.copyPages(
    doc,
    sourcePages.map((pageNumber) => pageNumber - 1)
  );
  copied.forEach((page, index) => {
    doc.insertPage(targetAfter + index, page);
  });
  return savePdf(doc);
}

export interface PdfInsertPagesOptions {
  /** 源 PDF 页码选择；默认全部 */
  pages?: number[] | 'all';
  /** 插入位置：在此页之后插入（1-based）；0 表示插入到开头；默认追加到末尾 */
  afterPage?: number;
}

/** 从另一个 PDF 复制页面并插入到指定位置（矢量页复制，保留原页面内容）。 */
export async function insertPdfPagesBuffer(
  buffer: Buffer,
  sourceBuffer: Buffer,
  options: PdfInsertPagesOptions = {}
): Promise<Buffer> {
  const doc = await loadPdf(buffer);
  const total = doc.getPageCount();
  const afterPage = options.afterPage ?? total;
  if (!Number.isInteger(afterPage) || afterPage < 0 || afterPage > total) {
    throw new PdfPageOperationError(
      'INVALID_ARGUMENT',
      `after_page 必须在 0–${total} 之间（收到 ${String(options.afterPage)}）`
    );
  }
  const sourceDoc = await loadPdf(sourceBuffer);
  const sourcePages = resolveTargetPages(sourceDoc, options.pages);
  const copied = await doc.copyPages(
    sourceDoc,
    sourcePages.map((pageNumber) => pageNumber - 1)
  );
  copied.forEach((page, index) => {
    doc.insertPage(afterPage + index, page);
  });
  return savePdf(doc);
}

export interface PdfSplitPart {
  range: string;
  buffer: Buffer;
  pageCount: number;
}

/** 按给定范围列表拆分 PDF；未提供范围时逐页拆分。 */
export async function splitPdfPagesBuffer(
  buffer: Buffer,
  rangeSpecs?: string[]
): Promise<PdfSplitPart[]> {
  const total = await getPdfPageCount(buffer);
  if (total === 0) {
    throw new PdfPageOperationError('INVALID_ARGUMENT', 'PDF 没有任何页面');
  }
  let specs: string[];
  if (rangeSpecs !== undefined) {
    if (!Array.isArray(rangeSpecs)) {
      throw new PdfPageOperationError(
        'INVALID_ARGUMENT',
        'split_ranges 必须是页码范围字符串数组'
      );
    }
    specs = rangeSpecs.map((spec) => String(spec).trim()).filter(Boolean);
    if (specs.length === 0) {
      throw new PdfPageOperationError(
        'INVALID_ARGUMENT',
        'split_ranges 不能为空数组'
      );
    }
  } else {
    specs = Array.from({ length: total }, (_, index) => String(index + 1));
  }
  const parts: PdfSplitPart[] = [];
  for (const spec of specs) {
    const sliced = await slicePdfPagesBuffer(buffer, spec);
    parts.push({
      range: spec,
      buffer: sliced.buffer,
      pageCount: sliced.pageCount,
    });
  }
  return parts;
}
