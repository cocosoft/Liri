// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * PDF 页面级操作（2026-12-25）：基于 pdf-lib 的矢量页复制/整理。
 * - 复制原页对象（字体、内容流、资源保留），输出文字可选中（替代 JPEG 栅格组装）；
 * - 提供切片 / 合并 / 旋转 / 重排 / 删除页；页码 1-based；
 * - 加密/损坏/越界一律抛结构化 `PdfPageOperationError`，不静默产出空文件。
 */
import { degrees, PDFDocument } from 'pdf-lib';
import { parsePdfPageSelection } from '../pdf/PdfPageSelection';

export type PdfPageOperationErrorCode =
  | 'PAGE_RANGE_INVALID'
  | 'INVALID_ARGUMENT'
  | 'ENCRYPTED'
  | 'CORRUPT';

export class PdfPageOperationError extends Error {
  readonly code: PdfPageOperationErrorCode;

  constructor(code: PdfPageOperationErrorCode, message: string) {
    super(message);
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
      throw new PdfPageOperationError('ENCRYPTED', `PDF 已加密，无法处理：${message}`);
    }
    throw new PdfPageOperationError('CORRUPT', `PDF 解析失败（文件可能损坏）：${message}`);
  }
}

async function savePdf(doc: PDFDocument): Promise<Buffer> {
  const bytes = await doc.save({ useObjectStreams: false });
  return Buffer.from(bytes);
}

function assertPageRange(pages: number[], totalPages: number, label = '页码'): void {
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
  return Array.from({ length: doc.getPageCount() }, (_, i) =>
    doc.getPage(i).getRotation().angle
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
    throw new PdfPageOperationError('INVALID_ARGUMENT', '至少需要一个 PDF 才能合并');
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
