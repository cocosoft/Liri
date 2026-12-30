// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * DocInspectTool — 任意文档的「第一跳」只读概览（2026-12-13，方案 §8 第 5 步）
 *
 * 只回答四个问题，**不返回正文**：
 *   1. 这是什么格式（扩展名 + 魔数双判 —— 扩展名说了不算）；
 *   2. 有多少页、文本层覆盖到什么程度；
 *   3. 哪些页没有可用文本层（`needsOcrPages`）；
 *   4. 下一步走哪条通道（`recommend`），并给出可照抄的下一次调用（INV-EC-A4）。
 *
 * ## 为什么独立成工具，而不是并入 `media_pdf_extract`
 * 见方案 §8 D-1：概览契约（毫秒级、任意格式、只读）与逐页内容契约（体量大、PDF 专属）
 * 是两种职责；合并会让一个工具承担两套出参，且 `media_pdf_extract` 改名是破坏性变更。
 *
 * ## 边界（如实）
 * - `pages` 只对 PDF 生效：PPTX/OFD 的「页」是幻灯片/版式页，整本扫描本身就是毫秒级；
 * - `images` 只统计**容器内嵌图片文件数**（OOXML 的 word|xl|ppt 下 media 目录、OFD 的 Res 目录）；
 *   PDF 的 XObject 图像不统计（需逐页算子扫描，成本与收益不成比例）⇒ 不返回该字段；
 * - `engines.localOcr` = 「本机 L2 媒体 worker 通道可达」，**不代表 easyocr 已安装**；
 *   真正能否识别只有调用 `media_pdf_extract{mode=ocr}` 时才知道（失败会归因 env_unavailable）；
 * - `engines.vision` 读「模型管理 → 任务分工」的 vision 映射，未配置即 false（不按模型名猜，CS02）；
 * - `recommend` 只给**通道形状**，不代表权限已获准：`vision` 仍需显式 `allowCloudUpload=true`。
 *
 * ## 不做的事
 * 不执行页面渲染（仅探测渲染就绪状态）、不发起 OCR/视觉请求、不写任何产物 —— 渲染属于 `document_render` / `media_pdf_extract`。
 */
import { readFile, stat } from 'fs/promises';
import { extname } from 'path';
import type {
  Tool,
  ToolInfo,
  ToolParam,
} from '@openliri/infra/utils/toolContract/Tool';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import type { ToolFailureKind } from '@openliri/infra/utils/toolContract/ToolResult';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import {
  isSparseTextPage,
  openPdfTextDocument,
} from '@openliri/infra/media/pdf/PdfTextLayer';
import { parsePdfPageSelection } from '@openliri/infra/media/pdf/PdfPageSelection';
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import {
  classifyZipEntries,
  detectDocFormat,
  DEFAULT_PROBE_BYTES,
  type DocContainer,
  type DocFormat,
  type DocFormatDetection,
} from '@openliri/infra/media/doc/formatDetect';
import {
  DocumentReadError,
  extractDocument,
  getDocumentReadiness,
  legacyOfficeConvertTarget,
  type DocumentReadiness,
} from '@openliri/infra/media/doc/documentReadService';
import { resolveOfficeKitCli } from '@openliri/infra/media/doc/officeKitAdapter';
import { getRenderReadiness } from '@openliri/infra/media/doc/renderService';
import { MAX_TOOL_RESULT_IMAGES_PER_REQUEST } from '@openliri/infra/constants/mediaLimits';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { resolveReadablePath } from './MediaPathGuard';
import { MediaErrorCode, MEDIA_ERROR_MESSAGES } from './MediaErrorCodes';
import type { MediaToolResult } from './MediaToolResult';
import { MEDIA_DOC_INSPECT_OUTPUT_JSON_SCHEMA } from './mediaOutputSchemas';
import { isLocalOcrAvailable } from './mediaL2';
import { getCloudVisionConfigStatus } from './visionDiagnostics';

const logger = getLogger('media:tool:doc-inspect');

const MIN_PROBE_BYTES = 4;
const MAX_PROBE_BYTES = 4096;

/** 单文件上限：概览会把文件整体读入内存（pdfjs / zip 都是内存解析），超限即拒绝而非 OOM */
const MAX_INSPECT_BYTES = 256 * 1024 * 1024;

/** 格式检测（`detectDocFormat` / `classifyZipEntries`）已下沉 infra，此处保留 re-export 兼容旧导入 */
export { classifyZipEntries, detectDocFormat };
export type { DocContainer, DocFormat, DocFormatDetection };

export type DocTextCoverage = 'full' | 'partial' | 'none';
export type DocRecommend =
  | 'text'
  | 'ocr'
  | 'vision'
  | 'render+ocr'
  | 'convert-first';

export interface DocEngines {
  /** 该格式是否有进程内文本层抽取器 */
  textLayer: boolean;
  /** 本机 L2 媒体识别通道是否可达（不代表 easyocr 已安装） */
  localOcr: boolean;
  /** 任务分工里是否配置了视觉模型 */
  vision: boolean;
}

/** 有进程内文本层抽取器的格式（其余格式只能转格式后再读） */
const TEXT_LAYER_FORMATS: ReadonlySet<DocFormat> = new Set<DocFormat>([
  'pdf',
  'docx',
  'xlsx',
  'pptx',
  'ofd',
]);

/**
 * 只能「先转换再读」的旧二进制/其它格式。
 * `.wps` / `.et` / `.dps` 是 WPS 自有二进制；`.doc` / `.ppt` 是 OLE 旧版 Office；
 * `.odt` / `.ods` / `.odp` 是 OpenDocument（zip 但本仓无抽取器）。
 */
const CONVERT_FIRST_EXTS: ReadonlySet<string> = new Set([
  '.wps',
  '.et',
  '.dps',
  '.doc',
  '.ppt',
  '.rtf',
  '.odt',
  '.ods',
  '.odp',
]);

/**
 * 由「覆盖情况 + 引擎可用性」给出通道建议（纯函数，供单测）。
 *
 * 规则：
 * - 无文本层抽取器的格式 ⇒ `convert-first`（WPS/旧版二进制/未识别容器）；
 * - 文本层完整 ⇒ `text`；
 * - 文本层缺失但**不是 PDF** ⇒ `convert-first`（进程内无渲染器，需先转格式）；
 * - PDF 整本无文本 ⇒ 本机 OCR 不可达且有视觉模型时 `vision`（避免推荐必然失败的 ocr），
 *   其余 `render+ocr`（纯扫描件，必须先渲染）；
 * - PDF 局部稀疏 ⇒ 本机 OCR 可达则 `ocr`，否则有视觉模型则 `vision`，两者皆无仍报 `ocr`
 *   （通道形状不变，可用性由 `engines` 如实体现）。
 */
export function recommendDocChannel(input: {
  format: DocFormat;
  textCoverage: DocTextCoverage;
  engines: DocEngines;
}): DocRecommend {
  if (!TEXT_LAYER_FORMATS.has(input.format)) return 'convert-first';
  if (input.textCoverage === 'full') return 'text';
  if (input.format !== 'pdf') return 'convert-first';
  if (input.textCoverage === 'none') {
    return !input.engines.localOcr && input.engines.vision
      ? 'vision'
      : 'render+ocr';
  }
  if (input.engines.localOcr) return 'ocr';
  return input.engines.vision ? 'vision' : 'ocr';
}

/** 逐页文本的覆盖统计（PPTX/OFD 用：空页即为需识别页） */
function coverageOfPages(pages: readonly string[]): {
  textCoverage: DocTextCoverage;
  needsOcrPages?: number[];
} {
  const needs: number[] = [];
  for (let i = 0; i < pages.length; i++) {
    if (pages[i].trim().length === 0) needs.push(i + 1);
  }
  const hasText = pages.some((page) => page.trim().length > 0);
  return {
    textCoverage: !hasText ? 'none' : needs.length === 0 ? 'full' : 'partial',
    ...(needs.length > 0 ? { needsOcrPages: needs } : {}),
  };
}

/** 容器内嵌图片数（不含 PDF：XObject 需逐页算子扫描） */
function countEmbeddedImages(
  format: DocFormat,
  names: readonly string[]
): number | undefined {
  const matcher =
    format === 'docx'
      ? /^word\/media\//
      : format === 'xlsx'
        ? /^xl\/media\//
        : format === 'pptx'
          ? /^ppt\/media\//
          : format === 'ofd'
            ? /(^|\/)Res\//
            : null;
  if (!matcher) return undefined;
  // 2026-12-18（T-05 / D-06）：zip 的目录条目（`ppt/media/`）不是图片文件，必须剔除
  return names.filter((name) => !name.endsWith('/') && matcher.test(name))
    .length;
}

/** 读取本机识别引擎可用性（不发起推理；云端视觉配置经统一诊断模块读取，R49） */
function readEngines(format: DocFormat): DocEngines {
  // 任务分工映射是**诊断字段**：读不到（组合根尚未初始化）不得让整次概览失败，
  // getCloudVisionConfigStatus 内部已捕获并如实返回 configured:false。
  const vision = getCloudVisionConfigStatus().configured;
  let localOcr = false;
  try {
    localOcr = isLocalOcrAvailable();
  } catch (err) {
    // 同上：`engines` 是诊断字段。媒体侧车开关要求**入口最早期**注入变体层
    // （`initVariantFlags`），任何未走标准入口的调用方（脚本 / 单测夹具 / 未来的嵌入场景）
    // 都会在这里抛错 —— 不能让它把整次概览打成失败。
    logger.warn('doc_inspect · 本机 OCR 通道探测失败，按不可用处理', {
      error: String(err),
    });
  }
  return {
    textLayer: TEXT_LAYER_FORMATS.has(format),
    localOcr,
    vision,
  };
}

interface InspectResult {
  pages?: number;
  textCoverage: DocTextCoverage;
  needsOcrPages?: number[];
  images?: number;
}

/** PDF：逐页读文本层，稀疏页即需识别页（`pages` 可限定扫描范围） */
async function inspectPdf(
  path: string,
  pageSpec: string | undefined
): Promise<InspectResult> {
  const doc = await openPdfTextDocument(path);
  try {
    const selection = parsePdfPageSelection(pageSpec, doc.totalPages);
    if (!selection.pages) {
      throw Object.assign(new Error(selection.error ?? '页码解析失败'), {
        mediaErrorCode: MediaErrorCode.PAGE_RANGE_INVALID,
      });
    }
    const pages = await doc.extractPages(selection.pages);
    const needs = pages
      .filter((page) => isSparseTextPage(page))
      .map((page) => page.pageNumber);
    const charCount = pages.reduce((sum, page) => sum + page.charCount, 0);
    return {
      pages: doc.totalPages,
      textCoverage:
        charCount === 0 ? 'none' : needs.length === 0 ? 'full' : 'partial',
      ...(needs.length > 0 ? { needsOcrPages: needs } : {}),
    };
  } finally {
    await doc.close();
  }
}

/**
 * 组装可照抄的下一次调用（INV-EC-A4：提示必须能直接执行）。
 *
 * 2026-12-14（真机 `session_mxmvk5wz36185d0a62`）：原来 `text` 一律指向
 * `media_pdf_extract`，而它是 **PDF 专用** —— docx 拿到"下一步：media_pdf_extract"后
 * 无法照抄，只能退回 `file_read`（当时又因 mammoth 缺失报「转换失败」），最终改去写 py 脚本。
 * 现在按格式分派：只有 PDF 走 `media_pdf_extract`；有进程内文本层的格式（docx/xlsx/pptx/ofd）
 * 走 `file_read`，但**必须先查就绪状态**（2026-12-18 T-05 / D-04）：读取器缺依赖时返回 `null`，
 * 不再给出必然失败的"可照抄"调用（真机 session_mxsmu6dgce2732a507 5/5 失败根因）。
 */
export function nextCallHint(
  recommend: DocRecommend,
  format: DocFormat,
  filePath: string,
  needsOcrPages: readonly number[] | undefined,
  readiness?: DocumentReadiness
): string | null {
  const quoted = JSON.stringify(filePath);
  const pageArg =
    needsOcrPages && needsOcrPages.length > 0
      ? `, pages="${needsOcrPages.join(',')}"`
      : '';
  switch (recommend) {
    case 'text':
      if (format === 'pdf') {
        return `media_pdf_extract(input=${quoted}, mode="text", pages="all")`;
      }
      // docx / xlsx / pptx / ofd：`file_read` 走统一文档读取服务直出 Markdown 正文；
      // 就绪探测不通过 ⇒ 不给必然失败的调用
      if ((readiness ?? getDocumentReadiness(format)) !== 'ready') return null;
      return `file_read(file_path=${quoted})`;
    case 'ocr':
      return `media_pdf_extract(input=${quoted}, mode="auto"${pageArg})`;
    case 'vision':
      return `media_pdf_extract(input=${quoted}, mode="vision", allowCloudUpload=true${pageArg})`;
    case 'render+ocr':
      return `media_pdf_extract(input=${quoted}, mode="ocr", pages="all")`;
    case 'convert-first':
      return `file_convert(file_path=${quoted}, target_format="md")`;
  }
}

/**
 * 2026-12-19（参考 DSH office-render → read_image 路径）：无文本层 PDF 在渲染器就绪时，
 * 优先给出 `document_render(..., attachToContext=true)` —— 渲染页图作为工具结果返回，
 * 不依赖本机 OCR，也不必走云端上传审批；渲染器未就绪则返回 null 回落原 nextCallHint。
 */
export function renderFirstNextCall(input: {
  format: DocFormat;
  textCoverage: DocTextCoverage;
  recommend: DocRecommend;
  renderReady: boolean;
  filePath: string;
  /** 已知需识别页（`inspected.needsOcrPages`）；用于生成 pageRange，避免整本 >20 页被拒 */
  needsOcrPages?: readonly number[];
}): string | null {
  if (
    input.format !== 'pdf' ||
    input.textCoverage !== 'none' ||
    !input.renderReady
  ) {
    return null;
  }
  if (input.recommend !== 'render+ocr' && input.recommend !== 'vision') {
    return null;
  }
  const pageRange = formatRenderPageRange(input.needsOcrPages);
  const pageArg = pageRange ? `, pageRange="${pageRange}"` : '';
  return `document_render(file_path=${JSON.stringify(input.filePath)}${pageArg}, attachToContext=true)`;
}

/**
 * 把需识别页压缩成 `document_render.pageRange` 语法（连续段 ≥2 压成 `a-b`）。
 *
 * 上限取 `MAX_TOOL_RESULT_IMAGES_PER_REQUEST`（单次请求最多附带的工具结果图片数）：
 * 渲染 20 页但请求层只带得走 4 张（其余被预算丢弃），等于让模型白等；按可附带配额
 * 分批渲染，每批图片都能真正进入上下文，后续页再按 totalPages 续渲染。
 */
export function formatRenderPageRange(
  pages: readonly number[] | undefined,
  max = MAX_TOOL_RESULT_IMAGES_PER_REQUEST
): string | null {
  const sorted = [
    ...new Set((pages ?? []).filter((n) => Number.isInteger(n) && n > 0)),
  ]
    .sort((a, b) => a - b)
    .slice(0, max);
  if (sorted.length === 0) return null;
  const parts: string[] = [];
  let start = sorted[0]!;
  let prev = start;
  for (let i = 1; i < sorted.length; i++) {
    const current = sorted[i]!;
    if (current === prev + 1) {
      prev = current;
      continue;
    }
    parts.push(start === prev ? `${start}` : `${start}-${prev}`);
    start = prev = current;
  }
  parts.push(start === prev ? `${start}` : `${start}-${prev}`);
  return parts.join(',');
}

const DOC_INSPECT_PARAMS: ToolParam[] = [
  {
    name: 'filePath',
    type: 'string',
    description:
      'Path to the document (pdf/docx/xlsx/xls/pptx/ofd/wps and legacy binary doc/ppt)',
    required: true,
  },
  {
    name: 'pages',
    type: 'string',
    description:
      'PDF only: page selection to scan ("all" default / "3" / "3-5" / "5-" / "-3" / "1,4,7-9"). ' +
      'Use it to inspect a large PDF in parts; other formats are always scanned whole',
    required: false,
    default: 'all',
  },
  {
    name: 'probeBytes',
    type: 'number',
    description:
      'Header bytes read for format sniffing (default 16); magic wins over the file extension',
    required: false,
    default: DEFAULT_PROBE_BYTES,
  },
];

const DOC_INSPECT_DESCRIPTION =
  'Inspect ANY document before reading it (read-only, no content returned): detects the real ' +
  'format, page count, text-layer coverage, which pages have no extractable text, and recommends ' +
  'the next channel (text / ocr / vision / render+ocr / convert-first) with a copy-pasteable next call. ' +
  'Use it first for PDF/DOCX/XLSX/PPTX/OFD/WPS uploads; then read content with media_pdf_extract ' +
  '(PDF) or file_read.';

export function createDocInspectTool(): Tool {
  return {
    name: 'doc_inspect',
    description: DOC_INSPECT_DESCRIPTION,
    params: DOC_INSPECT_PARAMS,
    aliases: ['document_inspect', 'doc_probe'],
    searchTips: [
      'document',
      'pdf',
      'docx',
      'xlsx',
      'pptx',
      'ofd',
      'wps',
      'inspect',
      'scan',
      'ocr',
      'pages',
      'text layer',
    ],
    isEnabled: () => true,
    isReadOnly: () => true,
    isDestructive: () => false,
    isConcurrencySafe: () => true,
    outputJsonSchema: MEDIA_DOC_INSPECT_OUTPUT_JSON_SCHEMA,

    async execute(
      input: Record<string, unknown>,
      _context: ToolUseContext
    ): Promise<MediaToolResult> {
      const startTime = Date.now();
      const failure = (
        error: string,
        errorCode: MediaErrorCode,
        failureKind?: ToolFailureKind
      ): MediaToolResult => ({
        status: ToolExecutionStatus.FAILURE,
        error,
        ...(failureKind ? { failureKind } : {}),
        executionTime: Date.now() - startTime,
        output: '',
        errorOutput: error,
        metadata: { errorCode },
        executionId: `doc_inspect_${Date.now()}`,
        toolName: 'doc_inspect',
        timestamp: Date.now(),
      });

      const rawPath = typeof input.filePath === 'string' ? input.filePath : '';
      if (!rawPath) {
        return failure(
          'filePath 必填：文档路径（pdf/docx/xlsx/xls/pptx/ofd/wps）',
          MediaErrorCode.FILE_NOT_FOUND
        );
      }
      const safe = resolveReadablePath(rawPath);
      if (!safe.valid) {
        return failure(
          safe.error ?? MEDIA_ERROR_MESSAGES[MediaErrorCode.PATH_INSECURE],
          MediaErrorCode.PATH_INSECURE
        );
      }
      const filePath = safe.path!;

      try {
        const info = await stat(filePath);
        if (!info.isFile()) {
          return failure(
            `不是文件：${filePath}`,
            MediaErrorCode.FILE_NOT_FOUND,
            'not_found'
          );
        }
        if (info.size > MAX_INSPECT_BYTES) {
          return failure(
            `文件过大（${(info.size / 1024 / 1024).toFixed(1)}MB），概览上限 ` +
              `${MAX_INSPECT_BYTES / 1024 / 1024}MB；请先用 office 工具转换或按页处理`,
            MediaErrorCode.FORMAT_UNSUPPORTED
          );
        }
      } catch (err) {
        if ((err as { code?: string }).code === 'ENOENT') {
          return failure(
            MEDIA_ERROR_MESSAGES[MediaErrorCode.FILE_NOT_FOUND],
            MediaErrorCode.FILE_NOT_FOUND,
            'not_found'
          );
        }
        throw err;
      }

      const ext = extname(filePath).toLowerCase();
      const probeBytes =
        typeof input.probeBytes === 'number' && input.probeBytes > 0
          ? Math.min(
              MAX_PROBE_BYTES,
              Math.max(MIN_PROBE_BYTES, Math.floor(input.probeBytes))
            )
          : DEFAULT_PROBE_BYTES;

      try {
        const handle = await readFile(filePath);
        const detection = detectDocFormat(ext, handle.subarray(0, probeBytes));
        let { format, container } = detection;

        // 扩展名不可信（或扩展名不在已知集合）时，用容器内条目定真身
        let zipNames: string[] | undefined;
        if (container === 'ooxml' || container === 'ofd') {
          try {
            zipNames = ZipArchive.open(handle).names();
          } catch (zipErr) {
            // #2712：ZIP 结构损坏（截断/central directory 缺失/offset 越界等）不能把
            // 底层 Buffer offset 原文抛给模型；归为文件损坏并给可操作诊断，细节仅留日志。
            logger.warn('doc_inspect: ZIP/OOXML 结构解析失败', {
              filePath,
              error: zipErr instanceof Error ? zipErr.message : String(zipErr),
            });
            return failure(
              '文件可能已损坏或不是有效的 docx/OOXML（ZIP 结构解析失败）；建议重新生成/重新导出，或先用 file_convert 转 Markdown 尝试恢复',
              MediaErrorCode.FILE_CORRUPTED,
              'tool_error'
            );
          }
          const byEntries = classifyZipEntries(zipNames);
          if (byEntries.format !== 'unrecognized') {
            format = byEntries.format;
            container = byEntries.container;
          }
        }

        // 旧格式 / OpenDocument：Kit 可用时按转换后的现代格式走同一检查通道
        const legacyTarget =
          format === 'unrecognized' ? legacyOfficeConvertTarget(ext) : null;
        const legacyViaKit =
          legacyTarget !== null && resolveOfficeKitCli() !== null;
        if (legacyTarget && legacyViaKit) format = legacyTarget;

        const engines = readEngines(format);
        const images = zipNames
          ? countEmbeddedImages(format, zipNames)
          : undefined;

        let inspected: InspectResult;
        if (format === 'pdf') {
          inspected = await inspectPdf(
            filePath,
            typeof input.pages === 'string' ? input.pages : undefined
          );
        } else if (format === 'docx' || format === 'xlsx') {
          // 2026-12-18（T-05）：与 file_read 同源走统一文档读取服务（含就绪探测）
          const extracted = await extractDocument(
            filePath,
            legacyViaKit ? {} : { format }
          );
          inspected = {
            textCoverage: extracted.text.trim().length === 0 ? 'none' : 'full',
          };
        } else if (format === 'pptx' || format === 'ofd') {
          const extracted = await extractDocument(
            filePath,
            legacyViaKit ? {} : { format }
          );
          const pagesText = extracted.pagesText ?? [];
          inspected = {
            pages: pagesText.length,
            ...coverageOfPages(pagesText),
          };
        } else if (CONVERT_FIRST_EXTS.has(ext)) {
          // 旧二进制 / WPS / OpenDocument：进程内无抽取器，如实报「需先转换」
          inspected = { textCoverage: 'none' };
        } else {
          return failure(
            `不支持的格式「${ext || '无扩展名'}」（按内容判定的容器：${container}）：` +
              '可概览的是 pdf/docx/xlsx/xls/pptx/ofd，以及可先转换的 doc/ppt/wps/et/dps/rtf/odt/ods/odp。' +
              '若扩展名与内容不符，请确认文件的真实类型；' +
              '纯文本请直接用 file_read；图片请用 image_analysis 或 media_ocr。',
            MediaErrorCode.FORMAT_UNSUPPORTED
          );
        }

        const recommend = recommendDocChannel({
          format,
          textCoverage: inspected.textCoverage,
          engines,
        });

        // 2026-12-14：`nextCall` 同时进 `data`（模型实际拿到的载荷是 data，见 chat 域
        // `result: toolResult.data || toolResult.result`）—— 只写在 `content` 里时，
        // 模型看不到这行"可照抄"，等于没给出口。
        // 2026-12-18（T-05）：同一份就绪状态既决定 nextCall，也写进报告（向后兼容的可选字段）。
        const documentReadiness =
          format !== 'pdf' && TEXT_LAYER_FORMATS.has(format)
            ? getDocumentReadiness(format)
            : undefined;
        // 2026-12-18（T-11 Phase A）：渲染就绪只探测不渲染；让模型先知道能否看版式
        const renderReady = getRenderReadiness(format);
        const renderReadiness = renderReady.ready
          ? { ready: true, renderer: renderReady.renderer }
          : {
              ready: false,
              reason: renderReady.reason,
              detail: renderReady.detail,
            };
        const renderNextCall = renderFirstNextCall({
          format,
          textCoverage: inspected.textCoverage,
          recommend,
          renderReady: renderReady.ready,
          filePath,
          ...(inspected.needsOcrPages
            ? { needsOcrPages: inspected.needsOcrPages }
            : {}),
        });
        const nextCall =
          renderNextCall ??
          nextCallHint(
            recommend,
            format,
            filePath,
            inspected.needsOcrPages,
            documentReadiness
          );
        const nextCallReady =
          documentReadiness !== undefined
            ? documentReadiness === 'ready'
            : undefined;
        const readinessReason =
          documentReadiness !== undefined && documentReadiness !== 'ready'
            ? documentReadiness.detail
            : undefined;
        const report = {
          success: true as const,
          format,
          container,
          ...(inspected.pages !== undefined ? { pages: inspected.pages } : {}),
          textCoverage: inspected.textCoverage,
          ...(inspected.needsOcrPages
            ? { needsOcrPages: inspected.needsOcrPages }
            : {}),
          ...(images !== undefined ? { images } : {}),
          engines,
          recommend,
          ...(nextCallReady !== undefined ? { nextCallReady } : {}),
          ...(readinessReason ? { readinessReason } : {}),
          render: renderReadiness,
          ...(nextCall ? { nextCall } : {}),
        };

        const lines = [
          `格式: ${format}（${container}）；` +
            (inspected.pages !== undefined
              ? `页数: ${inspected.pages}；`
              : '') +
            `文本覆盖: ${inspected.textCoverage}` +
            (inspected.needsOcrPages
              ? `（${inspected.needsOcrPages.length} 页无可用文本层：${inspected.needsOcrPages.join(',')}）`
              : '') +
            (images !== undefined ? `；内嵌图片: ${images}` : ''),
          `识别引擎: 文本层${engines.textLayer ? '✔' : '✘'} / 本机OCR${engines.localOcr ? '✔' : '✘'} / 视觉模型${engines.vision ? '✔' : '✘'}`,
          `建议通道: ${recommend}`,
          renderReadiness.ready
            ? `渲染就绪: 可用（${renderReadiness.renderer}）`
            : `渲染就绪: 不可用（${renderReadiness.detail}）`,
        ];
        if (nextCall) {
          lines.push(`下一步（可照抄）: ${nextCall}`);
        }
        if (renderNextCall) {
          lines.push(
            '说明: 该 PDF 无文本层，优先用 document_render 渲染页面并直接看图（不依赖本机 OCR/云端上传）；' +
              '若当前模型不支持图片输入，工具结果会回落为 image_analysis 提示。'
          );
        }
        if (readinessReason) {
          lines.push(
            `说明: ${format} 读取器当前不可用（${readinessReason}）⇒ 没有可照抄的正文读取通道，` +
              '请如实告知用户，不要改用脚本自行解析该格式'
          );
        }
        if (recommend === 'convert-first') {
          lines.push(
            '说明: 该格式进程内无文本层抽取器 ⇒ 先用 file_convert 转 Markdown/docx，或由 Office 应用另存为 docx 后再概览'
          );
        }
        if (
          recommend === 'ocr' ||
          recommend === 'render+ocr' ||
          recommend === 'vision'
        ) {
          lines.push(
            `说明: 本机 OCR 通道${engines.localOcr ? '可达' : '不可达'}；若未安装 easyocr，` +
              'media_pdf_extract 会如实返回 env_unavailable，可改用 mode=vision（需 allowCloudUpload=true）'
          );
        }
        const content = lines.join('\n');

        logger.info('Document inspected', {
          filePath,
          format,
          container,
          pages: inspected.pages,
          textCoverage: inspected.textCoverage,
          needsOcrPages: inspected.needsOcrPages?.length ?? 0,
          recommend,
        });

        return {
          status: ToolExecutionStatus.SUCCESS,
          data: report,
          output: content,
          errorOutput: '',
          metadata: {
            inputPath: filePath,
            format,
            container,
            recommend,
          },
          executionTime: Date.now() - startTime,
          executionId: `doc_inspect_${Date.now()}`,
          toolName: 'doc_inspect',
          timestamp: Date.now(),
          content,
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const explicitCode = (err as { mediaErrorCode?: MediaErrorCode })
          .mediaErrorCode;
        // 2026-12-18（T-05）：DocumentReadError 结构化归因（就绪/不支持/损坏/加密/过大）
        const docErrorCode =
          err instanceof DocumentReadError
            ? err.code === 'DOC_UNSUPPORTED_FORMAT' ||
              err.code === 'DOC_MISSING_DEPENDENCY'
              ? MediaErrorCode.FORMAT_UNSUPPORTED
              : err.code === 'DOC_CORRUPT' || err.code === 'DOC_ENCRYPTED'
                ? MediaErrorCode.FILE_CORRUPTED
                : MediaErrorCode.PROCESS_FAILED
            : undefined;
        const zipCorruptPattern =
          /offset.*out of range|invalid central directory|end of central directory|incorrect header check|crc|zip archive|zip structure|unexpected end of/i;
        const isZipCorrupt =
          err instanceof RangeError ||
          zipCorruptPattern.test(errMsg) ||
          errMsg.includes('不是有效的');
        const errorCode =
          explicitCode ??
          docErrorCode ??
          (isZipCorrupt
            ? MediaErrorCode.FILE_CORRUPTED
            : MediaErrorCode.PROCESS_FAILED);
        await handleError(err, {
          module: 'media:tool:doc-inspect',
          action: 'execute',
          context: { filePath, rawError: errMsg },
        });
        // 面向模型的损坏诊断：隐藏底层偏移数字，给出重新生成/转换恢复路径
        const displayMessage =
          errorCode === MediaErrorCode.FILE_CORRUPTED &&
          (err instanceof RangeError || zipCorruptPattern.test(errMsg))
            ? '文件可能已损坏或不是有效的 docx/OOXML（ZIP 结构解析失败）；建议重新生成/重新导出，或先用 file_convert 转 Markdown 尝试恢复'
            : errMsg;
        return failure(
          displayMessage,
          errorCode,
          errorCode === MediaErrorCode.PAGE_RANGE_INVALID
            ? undefined
            : 'tool_error'
        );
      }
    },

    getInfo(): ToolInfo {
      return {
        name: 'doc_inspect',
        description: DOC_INSPECT_DESCRIPTION,
        params: DOC_INSPECT_PARAMS,
        aliases: ['document_inspect', 'doc_probe'],
        searchTips: [
          'document',
          'pdf',
          'docx',
          'xlsx',
          'pptx',
          'ofd',
          'wps',
          'inspect',
          'ocr',
        ],
        enabled: true,
        readOnly: true,
        destructive: false,
        concurrencySafe: true,
        deferred: false,
        alwaysLoad: false,
        interruptBehavior: 'block',
        outputJsonSchema: MEDIA_DOC_INSPECT_OUTPUT_JSON_SCHEMA,
      };
    },
  };
}
