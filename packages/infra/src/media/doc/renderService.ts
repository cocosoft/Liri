// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * 文档页面渲染服务（T-11 Phase A，2026-12-18）
 *
 * 单一渲染编排：
 * - PDF：复用既有 `extractPdfPages`（pdftoppm 优先，pdf.js + @napi-rs/canvas 回退）；
 * - Office（pptx/docx/xlsx）：经 LibreOffice headless 转临时 PDF 后复用同一 PDF 渲染；
 * - 就绪探测：`getRenderReadiness`（可注入 probe，与 `documentReadService` 同风格）；
 * - 配额：页数 / DPI / 单图字节 / 总字节 / 输入大小 / 超时；超出直接失败并给可行动 hint。
 */
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { extname, join } from 'node:path';
import { resolveTempDir } from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';
import {
  DEFAULT_OFFICE_CONVERT_TIMEOUT_MS,
  DOC_RENDER_MAX_CONCURRENT,
  DOC_RENDER_QUEUE_WAIT_TIMEOUT_MS,
  DOC_RENDER_RESULT_CACHE_MAX_ENTRIES,
  RENDER_BLANK_PAGE_LUMA_THRESHOLD,
  RENDER_BLANK_PAGE_MAX_NONWHITE_RATIO,
  WORD_COM_DEFAULT_TIMEOUT_MS,
} from '../../constants/mediaLimits';
import {
  getDevAppRequire,
  getExternalRequire,
  loadSharp,
} from '../../utils/externalDeps';
import { extractPdfPages, type ExtractedPage } from '../pdf/PdfPageExtractor';
import {
  groupContiguousPages,
  parsePdfPageSelection,
} from '../pdf/PdfPageSelection';
import { openPdfTextDocument } from '../pdf/PdfTextLayer';
import {
  detectDocumentFormat,
  legacyOfficeConvertTarget,
} from './documentReadService';
import type { DocFormat } from './formatDetect';
import {
  convertOfficeToPdf,
  findExecutableInPath,
  resolveSofficePath,
  type OfficeConvertRunner,
} from './officeRenderAdapter';
import {
  kitConvertToPdf,
  kitRenderImages,
  resolveOfficeKitCli,
  type OfficeKitCli,
  type OfficeKitRunner,
} from './officeKitAdapter';
import { DocumentRenderError } from './renderErrors';
import {
  convertWordToPdfWithCom,
  isWordComAvailable,
  isWordComSupportedFormat,
  type WordComRunner,
} from './officeWordComAdapter';

export { DocumentRenderError } from './renderErrors';
export type {
  DocumentRenderErrorCode,
  DocumentRenderErrorOptions,
} from './renderErrors';

const logger = getLogger('media:doc:render-service');

export const DEFAULT_DOCUMENT_RENDER_DPI = 144;
export const MIN_RENDER_DPI = 72;
export const MAX_RENDER_DPI = 300;
export const DEFAULT_MAX_RENDER_PAGES = 20;
export const MAX_RENDER_INPUT_BYTES = 100 * 1024 * 1024;
export const MAX_RENDER_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_RENDER_TOTAL_BYTES = 32 * 1024 * 1024;

export type RenderFormat = 'pdf' | 'pptx' | 'docx' | 'xlsx';

const SUPPORTED_RENDER_FORMATS: ReadonlySet<DocFormat> = new Set<DocFormat>([
  'pdf',
  'pptx',
  'docx',
  'xlsx',
]);

const OFFICE_FORMATS: ReadonlySet<RenderFormat> = new Set<RenderFormat>([
  'pptx',
  'docx',
  'xlsx',
]);

export type PdfRendererKind = 'pdftoppm' | 'pdfjs';

export interface RenderReadinessProbe {
  resolveSofficePath?: () => string | null;
  resolveKitCli?: () => OfficeKitCli | null;
  hasPdftoppm?: () => boolean;
  hasPdfJsCanvas?: () => boolean;
  /** Windows Microsoft Word COM 可用（docx 回退引擎；缺省按本机探测） */
  hasWordCom?: () => boolean;
}

export type RenderReadiness =
  | { ready: true; renderer: string }
  | {
      ready: false;
      reason: 'missing-backend' | 'unsupported';
      detail: string;
      hint: string;
    };

function defaultHasPdftoppm(): boolean {
  return findExecutableInPath('pdftoppm') !== null;
}

function defaultHasPdfJsCanvas(): boolean {
  const packages = ['pdfjs-dist', '@napi-rs/canvas'];
  try {
    const req = getExternalRequire();
    return packages.every((name) => {
      try {
        req.resolve(name);
        return true;
      } catch {
        // @ignore-catch — 探测 app 锚点解析（见下）
        return false;
      }
    });
  } catch {
    // @ignore-catch — external require 不可用时回退 app 锚点
  }
  try {
    const devReq = getDevAppRequire();
    return packages.every((name) => {
      try {
        devReq.resolve(name);
        return true;
      } catch {
        // @ignore-catch — 依赖解析失败即视为不可用（就绪探测语义）
        return false;
      }
    });
  } catch {
    // @ignore-catch — 无法创建 require 即视为依赖不可用
    return false;
  }
}

function pdfBackend(probe?: RenderReadinessProbe): PdfRendererKind | null {
  const hasPdftoppm = probe?.hasPdftoppm ?? defaultHasPdftoppm;
  if (hasPdftoppm()) return 'pdftoppm';
  const hasPdfJs = probe?.hasPdfJsCanvas ?? defaultHasPdfJsCanvas;
  if (hasPdfJs()) return 'pdfjs';
  return null;
}

const readinessCache = new Map<RenderFormat, RenderReadiness>();

export function getRenderReadiness(
  format: DocFormat,
  probe?: RenderReadinessProbe
): RenderReadiness {
  const cacheable = !probe && SUPPORTED_RENDER_FORMATS.has(format);
  if (cacheable) {
    const cached = readinessCache.get(format as RenderFormat);
    if (cached) return cached;
  }

  let result: RenderReadiness;
  if (!SUPPORTED_RENDER_FORMATS.has(format)) {
    result = {
      ready: false,
      reason: 'unsupported',
      detail: `暂不支持渲染 ${format} 格式`,
      hint: '可改用 doc_inspect / file_read 读取文本；PDF 可用 media_pdf_extract，或先用 file_convert 转换后再试。',
    };
  } else if (format === 'pdf') {
    const backend = pdfBackend(probe);
    result = backend
      ? { ready: true, renderer: backend }
      : {
          ready: false,
          reason: 'missing-backend',
          detail: '未找到 pdftoppm，且 pdf.js/@napi-rs/canvas 不可用',
          hint: '可改用 media_pdf_extract(mode="text") 读取文本；或在具备 PDF 渲染依赖的环境重试。',
        };
  } else {
    const resolveSoffice = probe?.resolveSofficePath ?? resolveSofficePath;
    const sofficePath = resolveSoffice();
    const kit =
      probe !== undefined
        ? (probe.resolveKitCli?.() ?? null)
        : resolveOfficeKitCli();
    const hasWordCom = probe
      ? (probe.hasWordCom?.() ?? false)
      : isWordComAvailable();
    const wordComReady = format === 'docx' && hasWordCom;
    const engineLabel = kit
      ? 'libreoffice-kit'
      : sofficePath
        ? 'libreoffice'
        : wordComReady
          ? 'word-com'
          : null;
    if (!engineLabel) {
      result = {
        ready: false,
        reason: 'missing-backend',
        detail: '未找到 LibreOffice（soffice）或 LibreOffice Kit',
        hint: '请安装 LibreOffice 或配置 LibreOffice Kit 后重试；也可改用 doc_inspect / file_read 读取文本与备注。',
      };
    } else {
      const backend = pdfBackend(probe);
      result = backend
        ? { ready: true, renderer: `${engineLabel}+${backend}` }
        : {
            ready: false,
            reason: 'missing-backend',
            detail: `${engineLabel === 'libreoffice-kit' ? 'LibreOffice Kit' : engineLabel === 'word-com' ? 'Microsoft Word COM' : 'LibreOffice'} 已安装，但缺少 PDF 渲染器（pdftoppm 或 pdf.js/@napi-rs/canvas）`,
            hint: '可改用 doc_inspect / file_read 读取文本与备注；或在具备 PDF 渲染依赖的环境重试。',
          };
    }
  }

  if (cacheable) readinessCache.set(format as RenderFormat, result);
  return result;
}

/** 测试用：清空渲染就绪缓存 */
export function resetRenderReadinessCache(): void {
  readinessCache.clear();
}

/**
 * OFF-21（2026-12-19）：简单渲染结果 LRU 缓存（仅生产路径；注入 probe/runner/sofficePath 的
 * 测试路径不缓存）。命中前校验所有临时页图仍存在；文件被 TTL 清理后自动失效重渲染。
 */
const renderResultCache = new Map<string, DocumentRenderResult>();

/** 测试用：清空渲染结果缓存 */
export function resetRenderResultCache(): void {
  renderResultCache.clear();
}

interface RenderQueueWaiter {
  resolve: () => void;
  reject: (reason: unknown) => void;
  settled: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

let renderActiveCount = 0;
const renderWaiters: RenderQueueWaiter[] = [];

function acquireRenderQueueSlot(
  waitTimeoutMs: number = DOC_RENDER_QUEUE_WAIT_TIMEOUT_MS
): Promise<void> {
  if (renderActiveCount < DOC_RENDER_MAX_CONCURRENT) {
    renderActiveCount++;
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const waiter: RenderQueueWaiter = { resolve, reject, settled: false };
    waiter.timer = setTimeout(() => {
      if (waiter.settled) return;
      waiter.settled = true;
      const index = renderWaiters.indexOf(waiter);
      if (index >= 0) renderWaiters.splice(index, 1);
      reject(
        new DocumentRenderError(
          'RENDER_TIMEOUT',
          `渲染排队超时（${(waitTimeoutMs / 1000).toFixed(0)}s），当前有 ${renderActiveCount} 个渲染任务在执行`,
          {
            hint: '请稍后重试，或减少 pageRange 页数与降低 dpi 以加快渲染。',
          }
        )
      );
    }, waitTimeoutMs);
    renderWaiters.push(waiter);
  });
}

function releaseRenderQueueSlot(): void {
  while (renderWaiters.length > 0) {
    const next = renderWaiters.shift()!;
    if (next.settled) continue;
    next.settled = true;
    if (next.timer) clearTimeout(next.timer);
    next.resolve();
    return; // 槽位直接移交给下一个等待者，activeCount 不变
  }
  renderActiveCount = Math.max(0, renderActiveCount - 1);
}

/**
 * OFF-21（2026-12-19）：渲染并发控制槽位（超限排队；等待超时返回 RENDER_TIMEOUT）。
 * 导出仅供单测/复用验证；业务入口为 `renderDocument`。
 */
export async function withRenderQueueSlot<T>(
  task: () => Promise<T>,
  waitTimeoutMs?: number
): Promise<T> {
  await acquireRenderQueueSlot(waitTimeoutMs);
  try {
    return await task();
  } finally {
    releaseRenderQueueSlot();
  }
}

function cloneRenderResult(result: DocumentRenderResult): DocumentRenderResult {
  return { ...result, pages: result.pages.map((p) => ({ ...p })) };
}

function buildRenderCacheKey(
  inputPath: string,
  format: RenderFormat,
  options: RenderDocumentOptions
): string | null {
  // 注入依赖（测试替身）不缓存，避免跨测试串用模拟结果
  if (
    options.probe ||
    options.runner ||
    options.sofficePath !== undefined ||
    options.kit !== undefined ||
    options.kitRunner ||
    options.wordComRunner
  ) {
    return null;
  }
  try {
    const st = statSync(inputPath);
    return JSON.stringify([
      inputPath,
      st.mtimeMs,
      st.size,
      format,
      options.pageRange ?? null,
      options.sheet ?? null,
      options.range ?? null,
      options.dpi ?? null,
      options.format ?? null,
      options.maxPages ?? null,
      options.maxImageBytes ?? null,
      options.maxTotalBytes ?? null,
    ]);
  } catch {
    // @ignore-catch — 取不到 stat 则不缓存（不影响渲染）
    return null;
  }
}

function getCachedRenderResult(
  key: string | null
): DocumentRenderResult | null {
  if (!key) return null;
  const hit = renderResultCache.get(key);
  if (!hit) return null;
  renderResultCache.delete(key);
  if (!hit.pages.every((p) => existsSync(p.imagePath))) return null;
  renderResultCache.set(key, hit);
  return cloneRenderResult(hit);
}

function setCachedRenderResult(
  key: string | null,
  result: DocumentRenderResult
): void {
  if (!key) return;
  if (!renderResultCache.has(key)) {
    while (renderResultCache.size >= DOC_RENDER_RESULT_CACHE_MAX_ENTRIES) {
      const oldest = renderResultCache.keys().next().value;
      if (oldest === undefined) break;
      renderResultCache.delete(oldest);
    }
  }
  renderResultCache.set(key, cloneRenderResult(result));
}

export interface RenderDocumentOptions {
  pageRange?: string;
  /** xlsx 工作表精确名称（仅 LibreOffice Kit 引擎支持；与 pageRange 互斥） */
  sheet?: string;
  /** xlsx A1 单元格区域（需同时提供 sheet；仅 LibreOffice Kit 引擎支持） */
  range?: string;
  dpi?: number;
  format?: 'jpeg' | 'png';
  maxPages?: number;
  maxInputBytes?: number;
  maxImageBytes?: number;
  maxTotalBytes?: number;
  timeoutMs?: number;
  probe?: RenderReadinessProbe;
  runner?: OfficeConvertRunner;
  sofficePath?: string | null;
  /** 指定 LibreOffice Kit 入口（可选；`null` 禁用 Kit） */
  kit?: OfficeKitCli | null;
  /** 测试注入：替代真实 kit CLI 执行 */
  kitRunner?: OfficeKitRunner;
  /** 测试注入：替代 Windows Microsoft Word COM 导出（docx 回退引擎） */
  wordComRunner?: WordComRunner;
}

export interface RenderedDocumentPage {
  page: number;
  imagePath: string;
  format: string;
  width?: number;
  height?: number;
  bytes: number;
  /**
   * OFF-21（2026-12-19）：空白/透明页检测结果（复合白底后采样）。
   * `true` = 空白/透明；`undefined` = 解码器不可用，无法判定（不伪造结论）。
   */
  blank?: boolean;
}

export interface DocumentRenderResult {
  format: RenderFormat;
  renderer: string;
  pageCount: number;
  totalPages: number;
  pages: RenderedDocumentPage[];
  totalBytes: number;
  /** LibreOffice Kit 报告缺失的字体家族（仅 Kit 引擎提供时返回） */
  missingFonts?: string[];
}

/**
 * OFF-21（2026-12-19）：检测渲染页是否为空白/透明图。
 *
 * RGBA 复合到白底 → 缩放采样（64×64 内）→ 灰度；非白像素占比低于阈值即判空白。
 * sharp 不可用或图片无法解码时返回 `null`（无法验证，不当作非空白）。
 */
export async function detectBlankRenderedImage(
  imagePath: string
): Promise<boolean | null> {
  try {
    const sharp = loadSharp();
    const { data, info } = await sharp(imagePath)
      .flatten({ background: '#ffffff' })
      .resize(64, 64, { fit: 'inside' })
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const channels = info.channels || 1;
    let total = 0;
    let nonWhite = 0;
    for (let i = 0; i + channels <= data.length; i += channels) {
      total++;
      if (data[i]! < RENDER_BLANK_PAGE_LUMA_THRESHOLD) nonWhite++;
    }
    if (total === 0) return null;
    return nonWhite / total < RENDER_BLANK_PAGE_MAX_NONWHITE_RATIO;
  } catch (err) {
    // @ignore-catch — 解码器不可用/图片损坏时返回 null（无法判定），不伪造空白结论
    logger.debug('blank page detection skipped', {
      imagePath,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

function mapPdfError(err: unknown, inputPath: string): DocumentRenderError {
  if (err instanceof DocumentRenderError) return err;
  const message = err instanceof Error ? err.message : String(err);
  const lower = message.toLowerCase();
  if (
    lower.includes('password') ||
    lower.includes('encrypted') ||
    lower.includes('密码')
  ) {
    return new DocumentRenderError(
      'RENDER_ENCRYPTED',
      `文件受密码保护，无法渲染：${inputPath}`,
      {
        format: 'pdf',
        hint: '请先解密文件后重试；也可改用文本通道。',
      }
    );
  }
  if (
    lower.includes('均不可用') ||
    lower.includes('cannot find module') ||
    lower.includes('未安装')
  ) {
    return new DocumentRenderError(
      'RENDER_BACKEND_UNAVAILABLE',
      `PDF 渲染后端不可用：${message}`,
      {
        format: 'pdf',
        hint: '可改用 media_pdf_extract(mode="text") 读取文本；或在具备 PDF 渲染依赖的环境重试。',
      }
    );
  }
  if (lower.includes('timed out') || lower.includes('timeout')) {
    return new DocumentRenderError(
      'RENDER_TIMEOUT',
      `PDF 渲染超时：${inputPath}`,
      {
        format: 'pdf',
        hint: '可减少页数或降低 dpi 后重试。',
      }
    );
  }
  return new DocumentRenderError(
    'RENDER_CORRUPT',
    `PDF 渲染失败（文件可能损坏）：${message}`,
    {
      format: 'pdf',
      hint: '可用 doc_inspect / file_read 确认文件完整性；或改用文本通道。',
    }
  );
}

interface RenderPdfOptions {
  pageRange?: string;
  dpi: number;
  format: 'jpeg' | 'png';
  maxPages: number;
  maxImageBytes: number;
  maxTotalBytes: number;
}

interface RenderedPdfSelection {
  totalPages: number;
  pages: RenderedDocumentPage[];
  totalBytes: number;
}

async function renderPdfSelection(
  pdfPath: string,
  options: RenderPdfOptions
): Promise<RenderedPdfSelection> {
  let totalPages: number;
  try {
    const doc = await openPdfTextDocument(pdfPath);
    totalPages = doc.totalPages;
    await doc.close();
  } catch (err) {
    throw mapPdfError(err, pdfPath);
  }

  const selection = parsePdfPageSelection(options.pageRange, totalPages);
  if (!selection.pages) {
    throw new DocumentRenderError(
      'RENDER_PAGE_RANGE_INVALID',
      selection.error ?? '页码范围解析失败',
      {
        format: 'pdf',
        hint: '支持 "1" / "1-3" / "3-" / "-3" / "1,4,7-9"；请用 pageRange 缩小范围后重试。',
      }
    );
  }
  if (selection.pages.length > options.maxPages) {
    throw new DocumentRenderError(
      'RENDER_OUTPUT_TOO_LARGE',
      `本次请求 ${selection.pages.length} 页，超过单次渲染上限 ${options.maxPages} 页`,
      {
        format: 'pdf',
        hint: `请用 pageRange 缩小页码范围（单次最多 ${options.maxPages} 页），或降低 dpi 后重试。`,
      }
    );
  }

  const rendered: ExtractedPage[] = [];
  try {
    for (const group of groupContiguousPages(selection.pages)) {
      const part = await extractPdfPages(pdfPath, {
        startPage: group.start,
        endPage: group.end,
        dpi: options.dpi,
        format: options.format,
      });
      rendered.push(...part);
    }
  } catch (err) {
    throw mapPdfError(err, pdfPath);
  }
  rendered.sort((a, b) => a.pageNumber - b.pageNumber);

  let totalBytes = 0;
  const pages: RenderedDocumentPage[] = [];
  for (const page of rendered) {
    let bytes: number;
    try {
      bytes = statSync(page.imagePath).size;
    } catch {
      throw new DocumentRenderError(
        'RENDER_FAILED',
        `渲染产物不可读：${page.imagePath}`,
        {
          format: 'pdf',
          hint: '请重试；若持续失败，可改用文本通道。',
        }
      );
    }
    totalBytes += bytes;
    const blank = await detectBlankRenderedImage(page.imagePath);
    pages.push({
      page: page.pageNumber,
      imagePath: page.imagePath,
      format: page.format,
      ...(page.width !== undefined ? { width: page.width } : {}),
      ...(page.height !== undefined ? { height: page.height } : {}),
      bytes,
      ...(blank !== null ? { blank } : {}),
    });
  }

  const oversized = pages.find((p) => p.bytes > options.maxImageBytes);
  if (oversized || totalBytes > options.maxTotalBytes) {
    throw new DocumentRenderError(
      'RENDER_OUTPUT_TOO_LARGE',
      oversized
        ? `第 ${oversized.page} 页渲染图 ${oversized.bytes} 字节，超过单图上限 ${options.maxImageBytes} 字节`
        : `渲染图合计 ${totalBytes} 字节，超过单次上限 ${options.maxTotalBytes} 字节`,
      {
        format: 'pdf',
        hint: '请用 pageRange 减少页数，或降低 dpi（72–300）后重试。',
      }
    );
  }

  return { totalPages, pages, totalBytes };
}

/** Kit 优先：显式注入 kit/soffice/runner/probe 时保持注入语义，避免环境差异影响单测 */
function resolveRenderKit(options: RenderDocumentOptions): OfficeKitCli | null {
  if (options.kit !== undefined) return options.kit;
  if (options.probe) return options.probe.resolveKitCli?.() ?? null;
  if (
    options.sofficePath !== undefined ||
    options.runner ||
    options.wordComRunner
  ) {
    return null;
  }
  return resolveOfficeKitCli();
}

function isKitBackendUnavailable(err: unknown): boolean {
  return (
    err instanceof DocumentRenderError &&
    err.code === 'RENDER_BACKEND_UNAVAILABLE'
  );
}

function cleanupKitWorkDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    logger.warn('office-kit render cleanup failed', {
      dir,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Kit 直接输出的 PNG：若请求 jpeg 则用 sharp 转码；转码不可用时保持 PNG 并如实标注 */
async function normalizeKitImage(
  pngPath: string,
  requestedFormat: 'jpeg' | 'png'
): Promise<{ imagePath: string; format: 'jpeg' | 'png' }> {
  if (requestedFormat !== 'jpeg') return { imagePath: pngPath, format: 'png' };
  try {
    const sharp = loadSharp();
    const jpegPath = pngPath.replace(/\.png$/i, '.jpg');
    await sharp(pngPath).jpeg({ quality: 88 }).toFile(jpegPath);
    return { imagePath: jpegPath, format: 'jpeg' };
  } catch (err) {
    logger.warn('kit render jpeg conversion unavailable; keeping png', {
      pngPath,
      error: err instanceof Error ? err.message : String(err),
    });
    return { imagePath: pngPath, format: 'png' };
  }
}

/**
 * xlsx 按工作表/区域渲染（仅 LibreOffice Kit 引擎支持）：调用 kit `render --sheet --range`。
 * 产物落受管 temp（成功后保留供调用方读取；失败清理整个工作目录）。
 */
async function renderOfficeSheetRange(
  inputPath: string,
  format: RenderFormat,
  options: RenderDocumentOptions,
  kit: OfficeKitCli | null,
  pdfOptions: RenderPdfOptions
): Promise<DocumentRenderResult> {
  const sheet = options.sheet?.trim() || undefined;
  const range = options.range?.trim() || undefined;
  if (format !== 'xlsx') {
    throw new DocumentRenderError(
      'RENDER_INVALID_ARGUMENT',
      `sheet/range 仅支持 xlsx 工作簿（收到 ${format}）`,
      { format, hint: '请对 docx/pptx/pdf 使用 pageRange 选择页码。' }
    );
  }
  if (options.pageRange?.trim()) {
    throw new DocumentRenderError(
      'RENDER_INVALID_ARGUMENT',
      'sheet/range 与 pageRange 不能同时使用',
      {
        format,
        hint: '请只用 sheet（可加 range），或用 pageRange 按 PDF 页渲染。',
      }
    );
  }
  if (sheet === undefined) {
    throw new DocumentRenderError(
      'RENDER_INVALID_ARGUMENT',
      'range 需要同时提供 sheet（工作表精确名称）',
      {
        format,
        hint: '请传 sheet="<工作表名>"；可先 doc_inspect 查看工作表名。',
      }
    );
  }
  if (!kit) {
    throw new DocumentRenderError(
      'RENDER_BACKEND_UNAVAILABLE',
      '按工作表/区域渲染需要 LibreOffice Kit；当前未找到 LibreOffice Kit',
      {
        format,
        hint: '可改用 pageRange 按 PDF 页渲染，或安装/配置 LibreOffice Kit 后重试。',
      }
    );
  }

  const workDir = join(resolveTempDir(), 'document-render', randomUUID());
  mkdirSync(workDir, { recursive: true });
  const outputDir = join(workDir, 'kit-out');
  try {
    const manifest = await kitRenderImages(inputPath, {
      entry: kit,
      runner: options.kitRunner,
      outputDir,
      sheet,
      ...(range !== undefined ? { range } : {}),
      dpi: pdfOptions.dpi,
      maxPages: pdfOptions.maxPages,
      timeoutMs: options.timeoutMs,
    });
    const pages: RenderedDocumentPage[] = [];
    let totalBytes = 0;
    for (const img of manifest.images) {
      const normalized = await normalizeKitImage(img.path, pdfOptions.format);
      const bytes = statSync(normalized.imagePath).size;
      totalBytes += bytes;
      const blank = await detectBlankRenderedImage(normalized.imagePath);
      pages.push({
        page: img.page ?? img.index,
        imagePath: normalized.imagePath,
        format: normalized.format,
        ...(typeof img.width === 'number' ? { width: img.width } : {}),
        ...(typeof img.height === 'number' ? { height: img.height } : {}),
        bytes,
        ...(blank !== null ? { blank } : {}),
      });
    }
    const oversized = pages.find((p) => p.bytes > pdfOptions.maxImageBytes);
    if (oversized || totalBytes > pdfOptions.maxTotalBytes) {
      throw new DocumentRenderError(
        'RENDER_OUTPUT_TOO_LARGE',
        oversized
          ? `渲染图 ${oversized.bytes} 字节，超过单图上限 ${pdfOptions.maxImageBytes} 字节`
          : `渲染图合计 ${totalBytes} 字节，超过单次上限 ${pdfOptions.maxTotalBytes} 字节`,
        {
          format,
          hint: '请缩小 range 或降低 dpi（72–300）后重试。',
        }
      );
    }
    return {
      format,
      renderer: 'libreoffice-kit',
      pageCount: pages.length,
      totalPages: manifest.pageCount,
      pages,
      totalBytes,
      ...(manifest.missingFonts.length > 0
        ? { missingFonts: manifest.missingFonts }
        : {}),
    };
  } catch (err) {
    cleanupKitWorkDir(workDir);
    throw err;
  }
}

/**
 * 渲染文档页面为图片（PDF 复用既有渲染器；Office 走 LibreOffice Kit 优先，回退 LibreOffice headless）。
 * 经并发队列限流（OFF-21）；排队超时返回 RENDER_TIMEOUT。
 */
export async function renderDocument(
  inputPath: string,
  options: RenderDocumentOptions = {}
): Promise<DocumentRenderResult> {
  return withRenderQueueSlot(() => renderDocumentInternal(inputPath, options));
}

async function renderDocumentInternal(
  inputPath: string,
  options: RenderDocumentOptions = {}
): Promise<DocumentRenderResult> {
  const dpi = options.dpi ?? DEFAULT_DOCUMENT_RENDER_DPI;
  if (!Number.isFinite(dpi) || dpi < MIN_RENDER_DPI || dpi > MAX_RENDER_DPI) {
    throw new DocumentRenderError(
      'RENDER_INVALID_ARGUMENT',
      `dpi 必须在 ${MIN_RENDER_DPI}–${MAX_RENDER_DPI} 之间（收到 ${String(options.dpi)}）`,
      {
        hint: `请传 ${MIN_RENDER_DPI}–${MAX_RENDER_DPI} 的数值（默认 ${DEFAULT_DOCUMENT_RENDER_DPI}）。`,
      }
    );
  }
  const imageFormat = options.format ?? 'jpeg';
  if (imageFormat !== 'jpeg' && imageFormat !== 'png') {
    throw new DocumentRenderError(
      'RENDER_INVALID_ARGUMENT',
      `format 仅支持 jpeg / png（收到 ${String(options.format)}）`,
      { hint: '请传 format="jpeg" 或 format="png"。' }
    );
  }
  const maxPages = options.maxPages ?? DEFAULT_MAX_RENDER_PAGES;
  const maxInputBytes = options.maxInputBytes ?? MAX_RENDER_INPUT_BYTES;
  const maxImageBytes = options.maxImageBytes ?? MAX_RENDER_IMAGE_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_RENDER_TOTAL_BYTES;

  let fileStat;
  try {
    fileStat = await stat(inputPath);
  } catch (err) {
    if ((err as { code?: string })?.code === 'ENOENT') {
      throw new DocumentRenderError(
        'RENDER_FILE_NOT_FOUND',
        `文件不存在：${inputPath}`,
        { hint: '请确认文件路径是否正确后重试。' }
      );
    }
    throw new DocumentRenderError(
      'RENDER_FAILED',
      `无法访问文件：${inputPath}`,
      { hint: '请确认文件权限与路径后重试。' }
    );
  }
  if (!fileStat.isFile()) {
    throw new DocumentRenderError(
      'RENDER_FILE_NOT_FOUND',
      `不是文件：${inputPath}`,
      { hint: '请传入具体文件路径（目录不能渲染）。' }
    );
  }
  if (fileStat.size > maxInputBytes) {
    throw new DocumentRenderError(
      'RENDER_INPUT_TOO_LARGE',
      `文件过大（${(fileStat.size / 1024 / 1024).toFixed(1)}MB），渲染上限 ${maxInputBytes / 1024 / 1024}MB`,
      { hint: '请先拆分/压缩文件，或改用文本通道（doc_inspect / file_read）。' }
    );
  }

  let detected: DocFormat;
  try {
    const detection = await detectDocumentFormat(inputPath);
    detected = detection.format;
  } catch (err) {
    throw new DocumentRenderError(
      'RENDER_CORRUPT',
      `无法识别文档格式：${err instanceof Error ? err.message : String(err)}`,
      {
        hint: '请用 doc_inspect / file_read 确认真实格式与文件完整性；或改用文本通道。',
      }
    );
  }
  let format: RenderFormat;
  if (SUPPORTED_RENDER_FORMATS.has(detected)) {
    format = detected as RenderFormat;
  } else {
    // 旧格式 / OpenDocument：按转换后的现代格式走 Office 渲染管线（引擎可用时）
    const legacyTarget = legacyOfficeConvertTarget(extname(inputPath));
    if (!legacyTarget) {
      throw new DocumentRenderError(
        'RENDER_UNSUPPORTED_FORMAT',
        `暂不支持渲染 ${detected} 格式（支持 pdf / pptx / docx / xlsx）`,
        {
          format: detected,
          hint: '可改用 doc_inspect / file_read 读取文本；PDF 可用 media_pdf_extract，或先用 file_convert 转换后再试。',
        }
      );
    }
    format = legacyTarget;
  }

  const readiness = getRenderReadiness(format, options.probe);
  if (!readiness.ready) {
    throw new DocumentRenderError(
      'RENDER_BACKEND_UNAVAILABLE',
      readiness.detail,
      { format, hint: readiness.hint }
    );
  }

  const cacheKey = buildRenderCacheKey(inputPath, format, options);
  const cached = getCachedRenderResult(cacheKey);
  if (cached) {
    logger.info('document render cache hit', {
      inputPath,
      format,
      pageCount: cached.pages.length,
    });
    return cached;
  }

  const pdfOptions: RenderPdfOptions = {
    pageRange: options.pageRange,
    dpi: Math.round(dpi),
    format: imageFormat,
    maxPages,
    maxImageBytes,
    maxTotalBytes,
  };

  if (!OFFICE_FORMATS.has(format)) {
    const rendered = await renderPdfSelection(inputPath, pdfOptions);
    logger.info('document rendered', {
      inputPath,
      format,
      renderer: readiness.renderer,
      pageCount: rendered.pages.length,
      totalBytes: rendered.totalBytes,
    });
    const result: DocumentRenderResult = {
      format,
      renderer: readiness.renderer,
      pageCount: rendered.pages.length,
      totalPages: rendered.totalPages,
      pages: rendered.pages,
      totalBytes: rendered.totalBytes,
    };
    setCachedRenderResult(cacheKey, result);
    return result;
  }

  const kit = resolveRenderKit(options);
  const sheet = options.sheet?.trim() || undefined;
  const range = options.range?.trim() || undefined;
  if (sheet !== undefined || range !== undefined) {
    const result = await renderOfficeSheetRange(
      inputPath,
      format,
      options,
      kit,
      pdfOptions
    );
    logger.info('document rendered', {
      inputPath,
      format,
      renderer: result.renderer,
      pageCount: result.pageCount,
      totalBytes: result.totalBytes,
      sheet,
      range,
    });
    setCachedRenderResult(cacheKey, result);
    return result;
  }

  let rendererLabel = readiness.renderer;
  // 仅在真实生产路径（未注入测试替身）或显式注入 wordComRunner 时允许 Word COM 回退
  const wordComAllowed =
    options.wordComRunner !== undefined ||
    (process.platform === 'win32' &&
      options.probe === undefined &&
      options.sofficePath === undefined &&
      options.runner === undefined &&
      options.kit === undefined &&
      !options.kitRunner);
  if (kit) {
    try {
      const converted = await kitConvertToPdf(inputPath, {
        entry: kit,
        runner: options.kitRunner,
        timeoutMs: options.timeoutMs ?? DEFAULT_OFFICE_CONVERT_TIMEOUT_MS,
      });
      try {
        const rendered = await renderPdfSelection(
          converted.pdfPath,
          pdfOptions
        );
        const missingFonts = converted.missingFonts;
        const result: DocumentRenderResult = {
          format,
          renderer: rendererLabel,
          pageCount: rendered.pages.length,
          totalPages: rendered.totalPages,
          pages: rendered.pages,
          totalBytes: rendered.totalBytes,
          ...(missingFonts.length > 0 ? { missingFonts } : {}),
        };
        logger.info('document rendered', {
          inputPath,
          format,
          renderer: rendererLabel,
          pageCount: rendered.pages.length,
          totalBytes: rendered.totalBytes,
          engine: 'kit',
        });
        setCachedRenderResult(cacheKey, result);
        return result;
      } finally {
        converted.cleanup();
      }
    } catch (err) {
      const canFallback =
        isKitBackendUnavailable(err) &&
        options.kit === undefined &&
        !options.kitRunner;
      const fallbackSoffice = canFallback ? resolveSofficePath() : null;
      if (fallbackSoffice) {
        rendererLabel = rendererLabel.replace(
          /^libreoffice-kit/,
          'libreoffice'
        );
        logger.warn('LibreOffice Kit 不可用，回退系统 soffice 渲染', {
          inputPath,
          error: err instanceof Error ? err.message : String(err),
        });
      } else if (
        canFallback &&
        format === 'docx' &&
        wordComAllowed &&
        isWordComSupportedFormat(inputPath)
      ) {
        // 2026-12-21：Kit 不可用且本机无 soffice ⇒ 交给下方 Microsoft Word COM 回退
        rendererLabel = rendererLabel.replace(/^libreoffice-kit/, 'word-com');
        logger.warn('LibreOffice Kit 不可用，回退 Microsoft Word COM 渲染', {
          inputPath,
          error: err instanceof Error ? err.message : String(err),
        });
      } else {
        throw err;
      }
    }
  }

  const sofficePath =
    options.sofficePath !== undefined
      ? options.sofficePath
      : (options.probe?.resolveSofficePath?.() ?? resolveSofficePath());
  if (sofficePath) {
    const converted = await convertOfficeToPdf(inputPath, {
      sofficePath,
      timeoutMs: options.timeoutMs ?? DEFAULT_OFFICE_CONVERT_TIMEOUT_MS,
      runner: options.runner,
    });
    try {
      const rendered = await renderPdfSelection(converted.pdfPath, pdfOptions);
      logger.info('document rendered', {
        inputPath,
        format,
        renderer: rendererLabel,
        pageCount: rendered.pages.length,
        totalBytes: rendered.totalBytes,
      });
      const result: DocumentRenderResult = {
        format,
        renderer: rendererLabel,
        pageCount: rendered.pages.length,
        totalPages: rendered.totalPages,
        pages: rendered.pages,
        totalBytes: rendered.totalBytes,
      };
      setCachedRenderResult(cacheKey, result);
      return result;
    } finally {
      converted.cleanup();
    }
  }

  // 2026-12-21：Windows 且为 docx/doc ⇒ 回退 Microsoft Word COM 导出 PDF 后复用 PDF 渲染
  if (
    format === 'docx' &&
    wordComAllowed &&
    isWordComSupportedFormat(inputPath)
  ) {
    const converted = await convertWordToPdfWithCom(inputPath, {
      timeoutMs: options.timeoutMs ?? WORD_COM_DEFAULT_TIMEOUT_MS,
      ...(options.wordComRunner ? { runner: options.wordComRunner } : {}),
    });
    try {
      const rendered = await renderPdfSelection(converted.pdfPath, pdfOptions);
      logger.info('document rendered', {
        inputPath,
        format,
        renderer: rendererLabel,
        pageCount: rendered.pages.length,
        totalBytes: rendered.totalBytes,
        engine: 'word-com',
      });
      const result: DocumentRenderResult = {
        format,
        renderer: rendererLabel,
        pageCount: rendered.pages.length,
        totalPages: rendered.totalPages,
        pages: rendered.pages,
        totalBytes: rendered.totalBytes,
      };
      setCachedRenderResult(cacheKey, result);
      return result;
    } finally {
      converted.cleanup();
    }
  }

  throw new DocumentRenderError(
    'RENDER_BACKEND_UNAVAILABLE',
    '未找到 LibreOffice（soffice）或 LibreOffice Kit',
    {
      format,
      hint: '请安装 LibreOffice 或配置 LibreOffice Kit 后重试；也可改用 doc_inspect / file_read 读取文本与备注。',
    }
  );
}
