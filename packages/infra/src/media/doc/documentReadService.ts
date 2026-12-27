// MIT License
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
 * 统一文档读取服务（2026-12-18，T-02 / 方案 §4）
 *
 * 目标：`doc_inspect` / `file_read` / `file_convert` 共用同一份「格式判定 + 抽取器 + 就绪探测」，
 * 消除「概览说能读、正文读不了」的双轨（D-03/D-04/D-12）。
 *
 * ## 约定
 * - 一个格式只有一个抽取实现（见 `HANDLERS`）；
 * - `readiness` 在首次调用时探测并缓存；测试可注入 `probe` 绕过缓存；
 * - 失败一律抛 {@link DocumentReadError}（带结构化 `code`），由工具层转成模型可见提示；
 *   文案不包含 `npm install ...` 这类端用户无法照做的建议。
 */
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { open, readFile } from 'fs/promises';
import { extname } from 'node:path';
import { getExternalRequire } from '../../utils/externalDeps';
import {
  kitConvertOfficeDocument,
  resolveOfficeKitCli,
  type KitConvertDocumentResult,
} from './officeKitAdapter';
import { DocumentRenderError } from './renderErrors';
import { DocxExtractor } from './DocxExtractor';
import { XlsxExtractor } from './XlsxExtractor';
import { PptxExtractor } from './PptxExtractor';
import { OfdExtractor } from './OfdExtractor';
import { PdfDocumentExtractor } from './PdfDocumentExtractor';
import {
  classifyZipEntries,
  detectDocFormat,
  DEFAULT_PROBE_BYTES,
  type DocContainer,
  type DocFormat,
  type DocFormatDetection,
} from './formatDetect';
import type { DocumentExtractor, ExtractedDocument } from './types';
import { ZipArchive } from './zipArchive';

export type {
  DocContainer,
  DocFormat,
  DocFormatDetection,
} from './formatDetect';

export interface DocumentHandlerCapabilities {
  /** 有进程内文本层抽取器 */
  textLayer: boolean;
  /** 支持按页读取（`pagesText`） */
  pages: boolean;
  /** 抽取演讲者备注（PPTX） */
  notes: boolean;
  /** 产出 Markdown 富文本 */
  markdown: boolean;
}

export type DocumentReadinessReason = 'missing-dep' | 'unsupported' | 'corrupt';

export interface DocumentReadinessNotReady {
  reason: DocumentReadinessReason;
  detail: string;
}

export type DocumentReadiness = 'ready' | DocumentReadinessNotReady;

export interface DocumentHandler {
  format: DocFormat;
  extractor: DocumentExtractor;
  capabilities: DocumentHandlerCapabilities;
  /** 该抽取器依赖的 npm 包（就绪探测用） */
  dependencies: string[];
}

export type DocumentReadErrorCode =
  | 'DOC_UNSUPPORTED_FORMAT'
  | 'DOC_MISSING_DEPENDENCY'
  | 'DOC_CORRUPT'
  | 'DOC_TOO_LARGE'
  | 'DOC_ENCRYPTED';

export class DocumentReadError extends AppError {
  override code: DocumentReadErrorCode;
  readonly format?: DocFormat;

  constructor(
    code: DocumentReadErrorCode,
    message: string,
    format?: DocFormat
  ) {
    super(message, ErrorCategory.DATA, ErrorSeverity.MEDIUM, code);
    this.name = 'DocumentReadError';
    this.code = code;
    this.format = format;
  }
}

const HANDLERS: ReadonlyMap<DocFormat, DocumentHandler> = new Map<
  DocFormat,
  DocumentHandler
>([
  [
    'pdf',
    {
      format: 'pdf',
      extractor: new PdfDocumentExtractor(),
      capabilities: {
        textLayer: true,
        pages: true,
        notes: false,
        markdown: true,
      },
      dependencies: ['pdfjs-dist'],
    },
  ],
  [
    'docx',
    {
      format: 'docx',
      extractor: new DocxExtractor(),
      capabilities: {
        textLayer: true,
        pages: false,
        notes: false,
        markdown: true,
      },
      dependencies: ['mammoth'],
    },
  ],
  [
    'xlsx',
    {
      format: 'xlsx',
      extractor: new XlsxExtractor(),
      capabilities: {
        textLayer: true,
        pages: false,
        notes: false,
        markdown: true,
      },
      dependencies: ['xlsx'],
    },
  ],
  [
    'pptx',
    {
      format: 'pptx',
      extractor: new PptxExtractor(),
      capabilities: {
        textLayer: true,
        pages: true,
        notes: true,
        markdown: true,
      },
      dependencies: [],
    },
  ],
  [
    'ofd',
    {
      format: 'ofd',
      extractor: new OfdExtractor(),
      capabilities: {
        textLayer: true,
        pages: true,
        notes: false,
        markdown: true,
      },
      dependencies: [],
    },
  ],
]);

/** 旧格式/OpenDocument → 现代 OOXML 的 Kit 转换目标（读取/渲染前先转换） */
const LEGACY_OFFICE_TARGETS: Readonly<
  Record<string, 'docx' | 'xlsx' | 'pptx'>
> = {
  '.doc': 'docx',
  '.odt': 'docx',
  '.ppt': 'pptx',
  '.odp': 'pptx',
  '.ods': 'xlsx',
};

/**
 * 旧格式/OpenDocument 经 LibreOffice Kit 转成现代 OOXML 的目标格式。
 * 传入扩展名（`.doc`）或路径均可；非映射范围返回 `null`。
 */
export function legacyOfficeConvertTarget(
  extOrPath: string
): 'docx' | 'xlsx' | 'pptx' | null {
  const trimmed = extOrPath.trim();
  const key =
    trimmed.startsWith('.') && !trimmed.includes('/') && !trimmed.includes('\\')
      ? trimmed.toLowerCase()
      : extname(trimmed).toLowerCase();
  return LEGACY_OFFICE_TARGETS[key] ?? null;
}

function mapLegacyConvertError(
  err: unknown,
  format: DocFormat
): DocumentReadError {
  if (err instanceof DocumentReadError) return err;
  if (err instanceof DocumentRenderError) {
    if (err.code === 'RENDER_BACKEND_UNAVAILABLE') {
      return new DocumentReadError(
        'DOC_MISSING_DEPENDENCY',
        `读取旧格式需要 LibreOffice Kit：${err.message}`,
        format
      );
    }
    if (err.code === 'RENDER_ENCRYPTED') {
      return new DocumentReadError(
        'DOC_ENCRYPTED',
        '旧格式文件已加密，无法读取；请先去密码后重试',
        format
      );
    }
    if (err.code === 'RENDER_INPUT_TOO_LARGE') {
      return new DocumentReadError('DOC_TOO_LARGE', err.message, format);
    }
    return new DocumentReadError(
      'DOC_CORRUPT',
      `旧格式转换失败：${err.message}`,
      format
    );
  }
  return new DocumentReadError(
    'DOC_CORRUPT',
    err instanceof Error ? err.message : String(err),
    format
  );
}

/**
 * 旧格式读取：经 LibreOffice Kit 转成现代 OOXML（受管 temp）→ 递归走既有抽取器 → 清理。
 * 返回结果的 `path/ext` 仍指向原文件，`text/markdown/pagesText/meta` 来自转换产物。
 */
async function extractLegacyOfficeDocument(
  path: string,
  targetExt: 'docx' | 'xlsx' | 'pptx',
  format: DocFormat
): Promise<ExtractedDocument> {
  const originalExt = extname(path).toLowerCase();
  let converted: KitConvertDocumentResult;
  try {
    converted = await kitConvertOfficeDocument(path, targetExt);
  } catch (err) {
    throw mapLegacyConvertError(err, format);
  }
  try {
    const inner = await extractDocument(converted.filePath, {
      format: targetExt,
    });
    return { ...inner, path, ext: originalExt };
  } finally {
    converted.cleanup();
  }
}

/** 依赖可解析探测（默认走 infra 上下文；测试可注入） */
export type DependencyProbe = (dependency: string) => boolean;

function defaultDependencyProbe(dependency: string): boolean {
  try {
    getExternalRequire().resolve(dependency);
    return true;
  } catch {
    // @ignore-catch — 依赖探测：解析失败即「不可用」，由就绪状态如实返回 missing-dep
    return false;
  }
}

const readinessCache = new Map<DocFormat, DocumentReadiness>();

/** 查格式处理器（无抽取器的格式返回 `null`） */
export function getDocumentHandler(format: DocFormat): DocumentHandler | null {
  return HANDLERS.get(format) ?? null;
}

/**
 * 查询格式的读取就绪状态。
 *
 * - 无处理器 ⇒ `{ reason: 'unsupported' }`；
 * - 依赖不可解析 ⇒ `{ reason: 'missing-dep' }`（不引导端用户 `npm install`）；
 * - 否则 `'ready'`。默认探测结果缓存；传入 `probe` 时实时计算且不写缓存。
 */
export function getDocumentReadiness(
  format: DocFormat,
  probe?: DependencyProbe
): DocumentReadiness {
  if (!probe) {
    const cached = readinessCache.get(format);
    if (cached) return cached;
  }
  const handler = HANDLERS.get(format);
  let result: DocumentReadiness;
  if (!handler) {
    result = { reason: 'unsupported', detail: `不支持读取 ${format} 格式` };
  } else {
    const check = probe ?? defaultDependencyProbe;
    const missing = handler.dependencies.filter((dep) => !check(dep));
    result =
      missing.length > 0
        ? {
            reason: 'missing-dep',
            detail: `${format} 读取器缺少内部依赖：${missing.join(', ')}`,
          }
        : 'ready';
  }
  if (!probe) readinessCache.set(format, result);
  return result;
}

/** 测试用：清空就绪缓存 */
export function resetDocumentReadinessCache(): void {
  readinessCache.clear();
}

export interface DetectDocumentFormatOptions {
  headBytes?: Buffer;
  /** 调用方已读入的完整文件内容（避免二次读盘） */
  buffer?: Buffer;
}

async function readHead(path: string, bytes: number): Promise<Buffer> {
  const handle = await open(path, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * 检测文档真实格式（魔数 + zip 容器条目 + 扩展名兜底）。
 *
 * ZIP 容器会列出条目定真身（扩展名改名/缺失也能识别为 pptx/docx/xlsx/ofd）；
 * 容器损坏时保留扩展名结论，由抽取阶段报结构化错误。
 * 纯文本等非容器文件只读头部（{@link DEFAULT_PROBE_BYTES} 字节），不整份读盘。
 */
export async function detectDocumentFormat(
  path: string,
  options: DetectDocumentFormatOptions = {}
): Promise<DocFormatDetection> {
  const ext = extname(path).toLowerCase();
  const head =
    options.headBytes ??
    options.buffer?.subarray(0, DEFAULT_PROBE_BYTES) ??
    (await readHead(path, DEFAULT_PROBE_BYTES));
  const detection = detectDocFormat(ext, head);

  if (detection.container === 'ooxml' || detection.container === 'ofd') {
    try {
      const buf = options.buffer ?? (await readFile(path));
      const names = ZipArchive.open(buf).names();
      const byEntries = classifyZipEntries(names);
      if (byEntries.format !== 'unrecognized') return byEntries;
    } catch {
      // @ignore-catch — 容器损坏或非 zip：保留按扩展名/魔数得出的结论，抽取阶段再报结构化错误
    }
  }
  return detection;
}

export interface ExtractDocumentOptions extends DetectDocumentFormatOptions {
  /** 已知格式（跳过检测） */
  format?: DocFormat;
  /** 依赖探测（测试注入） */
  probe?: DependencyProbe;
}

function mapExtractFailure(err: unknown, format: DocFormat): DocumentReadError {
  if (err instanceof DocumentReadError) return err;
  const message = err instanceof Error ? err.message : String(err);
  if (/zip64/i.test(message)) {
    return new DocumentReadError(
      'DOC_TOO_LARGE',
      `${format} 文件超出当前读取器支持的容器上限（zip64），无法读取`,
      format
    );
  }
  if (/(已加密|密码保护|encrypted package|is encrypted)/i.test(message)) {
    return new DocumentReadError(
      'DOC_ENCRYPTED',
      `${format} 文件已加密，无法在进程内读取；请先用 Office / WPS 去除密码后再读`,
      format
    );
  }
  return new DocumentReadError('DOC_CORRUPT', message, format);
}

/**
 * 按统一服务抽取文档。
 *
 * 返回的 `ExtractedDocument` 保证带 `markdown`（无富文本时回退为 `text`）；
 * 就绪失败 / 不支持 / 容器损坏均抛带 `code` 的 {@link DocumentReadError}。
 */
export async function extractDocument(
  path: string,
  options: ExtractDocumentOptions = {}
): Promise<ExtractedDocument> {
  let format: DocFormat;
  let container: DocContainer | undefined;
  if (options.format) {
    format = options.format;
  } else {
    const detection = await detectDocumentFormat(path, options);
    format = detection.format;
    container = detection.container;
  }

  // 现代 OOXML 扩展名 + OLE 容器 = 加密 Office（EncryptedPackage），不是旧版 .doc/.ppt
  if (
    format === 'unrecognized' &&
    container === 'binary' &&
    ['.docx', '.xlsx', '.pptx'].includes(extname(path).toLowerCase())
  ) {
    throw new DocumentReadError(
      'DOC_ENCRYPTED',
      `${extname(path).toLowerCase()} 文件已加密（OLE 加密容器），无法在进程内读取；请先用 Office / WPS 去除密码后再读`,
      format
    );
  }

  // 旧格式 / OpenDocument：Kit 可用时先转现代 OOXML 再走既有抽取器；缺 Kit 给出可行动提示
  const legacyTarget = legacyOfficeConvertTarget(extname(path));
  if (format === 'unrecognized' && legacyTarget) {
    if (!resolveOfficeKitCli()) {
      throw new DocumentReadError(
        'DOC_UNSUPPORTED_FORMAT',
        `当前构建不支持直接读取 ${extname(path).toLowerCase()} 旧格式；可安装并配置 LibreOffice Kit 后重试，或先另存为 .${legacyTarget}`,
        format
      );
    }
    return extractLegacyOfficeDocument(path, legacyTarget, format);
  }

  const handler = getDocumentHandler(format);
  if (!handler) {
    throw new DocumentReadError(
      'DOC_UNSUPPORTED_FORMAT',
      `当前构建不支持读取 ${format} 格式` +
        (container ? `（容器：${container}）` : ''),
      format
    );
  }

  const readiness = getDocumentReadiness(format, options.probe);
  if (readiness !== 'ready') {
    throw new DocumentReadError(
      readiness.reason === 'missing-dep'
        ? 'DOC_MISSING_DEPENDENCY'
        : 'DOC_UNSUPPORTED_FORMAT',
      readiness.detail,
      format
    );
  }

  try {
    const extracted = await handler.extractor.extract(path);
    return {
      ...extracted,
      markdown: extracted.markdown ?? extracted.text,
    };
  } catch (err) {
    throw mapExtractFailure(err, format);
  }
}
