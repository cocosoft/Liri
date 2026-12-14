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
 * 不渲染页面、不发起 OCR/视觉请求、不写任何产物 —— 那些属于 `media_pdf_extract`。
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
import { DocxExtractor } from '@openliri/infra/media/doc/DocxExtractor';
import { XlsxExtractor } from '@openliri/infra/media/doc/XlsxExtractor';
import { PptxExtractor } from '@openliri/infra/media/doc/PptxExtractor';
import { OfdExtractor } from '@openliri/infra/media/doc/OfdExtractor';
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import {
  getAiModelCatalogPort,
  hasAiModelCatalogPort,
} from '@openliri/infra/utils/aiContract/modelCatalog';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { resolveReadablePath } from './MediaPathGuard';
import { MediaErrorCode, MEDIA_ERROR_MESSAGES } from './MediaErrorCodes';
import type { MediaToolResult } from './MediaToolResult';
import { MEDIA_DOC_INSPECT_OUTPUT_JSON_SCHEMA } from './mediaOutputSchemas';
import { isLocalOcrAvailable } from './ImageAnalysisTool';

const logger = getLogger('media:tool:doc-inspect');

/** 格式识别的头部读取字节数（PDF `%PDF-` 5 字节、ZIP 4 字节、OLE 8 字节足够） */
const DEFAULT_PROBE_BYTES = 16;
const MIN_PROBE_BYTES = 4;
const MAX_PROBE_BYTES = 4096;

/** 单文件上限：概览会把文件整体读入内存（pdfjs / zip 都是内存解析），超限即拒绝而非 OOM */
const MAX_INSPECT_BYTES = 256 * 1024 * 1024;

const DOC_PDF_MAGIC = Buffer.from('%PDF-', 'latin1');
const DOC_ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const OLE_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

/**
 * 内容格式。无法识别时取 `unrecognized` 而非 `unknown`：后者是已登记的**状态机词汇**
 * （`TaskRun` 的终态），出现在新文件里会被 `lint:state-ratchet` 判为「未报备的状态字面量」——
 * 本字段是**文档格式**而非状态，不应为它去污染状态词汇基线。
 */
export type DocFormat =
  | 'pdf'
  | 'docx'
  | 'xlsx'
  | 'pptx'
  | 'ofd'
  | 'wps'
  | 'unrecognized';
export type DocContainer = 'ooxml' | 'pdf' | 'ofd' | 'binary';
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

export interface DocFormatDetection {
  format: DocFormat;
  container: DocContainer;
}

/** 有进程内文本层抽取器的格式（其余格式只能转格式后再读） */
const TEXT_LAYER_FORMATS: ReadonlySet<DocFormat> = new Set<DocFormat>([
  'pdf',
  'docx',
  'xlsx',
  'pptx',
  'ofd',
]);

/** 扩展名 → zip 容器内的格式（仅用于魔数为 ZIP 时的快速结论） */
const ZIP_EXT_FORMATS: ReadonlyMap<string, DocFormat> = new Map([
  ['.docx', 'docx'],
  ['.xlsx', 'xlsx'],
  ['.pptx', 'pptx'],
  ['.ofd', 'ofd'],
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

function startsWithMagic(head: Buffer, magic: Buffer): boolean {
  return (
    head.length >= magic.length && head.subarray(0, magic.length).equals(magic)
  );
}

function zipDetection(format: DocFormat): DocFormatDetection {
  return { format, container: format === 'ofd' ? 'ofd' : 'ooxml' };
}

/**
 * 按扩展名 + 头部魔数判定格式（纯函数，供单测）。
 *
 * 规则：**魔数优先**（扩展名会被改名/伪造）；魔数为 ZIP 时先用扩展名给出结论，
 * 扩展名不可信时由调用方用 {@link classifyZipEntries} 读容器内条目再定。
 */
export function detectDocFormat(ext: string, head: Buffer): DocFormatDetection {
  const lower = ext.toLowerCase();
  const extFormat = ZIP_EXT_FORMATS.get(lower);

  if (startsWithMagic(head, DOC_PDF_MAGIC)) {
    return { format: 'pdf', container: 'pdf' };
  }
  if (startsWithMagic(head, DOC_ZIP_MAGIC)) {
    return extFormat
      ? zipDetection(extFormat)
      : { format: 'unrecognized', container: 'ooxml' };
  }
  if (startsWithMagic(head, OLE_MAGIC)) {
    // `.xls` 虽为 OLE，但 SheetJS 可直接读 ⇒ 仍按可抽取处理（container 如实标 binary）
    if (lower === '.xls') return { format: 'xlsx', container: 'binary' };
    if (lower === '.wps') return { format: 'wps', container: 'binary' };
    return { format: 'unrecognized', container: 'binary' };
  }

  // 头部不足以判定（空文件 / 未知二进制）：只按扩展名给结论，不猜内容
  if (lower === '.pdf') return { format: 'pdf', container: 'pdf' };
  if (extFormat) return zipDetection(extFormat);
  if (lower === '.xls') return { format: 'xlsx', container: 'binary' };
  if (lower === '.wps') return { format: 'wps', container: 'binary' };
  return { format: 'unrecognized', container: 'binary' };
}

/** 按 zip 条目名判定容器内的文档格式（纯函数，供单测） */
export function classifyZipEntries(
  names: readonly string[]
): DocFormatDetection {
  if (names.some((name) => /(^|\/)Pages\/[^/]+\/Content\.xml$/i.test(name))) {
    return { format: 'ofd', container: 'ofd' };
  }
  if (names.some((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))) {
    return { format: 'pptx', container: 'ooxml' };
  }
  if (names.some((name) => /^word\/document\.xml$/i.test(name))) {
    return { format: 'docx', container: 'ooxml' };
  }
  if (names.some((name) => /^xl\/workbook\.xml$/i.test(name))) {
    return { format: 'xlsx', container: 'ooxml' };
  }
  return { format: 'unrecognized', container: 'ooxml' };
}

/**
 * 由「覆盖情况 + 引擎可用性」给出通道建议（纯函数，供单测）。
 *
 * 规则：
 * - 无文本层抽取器的格式 ⇒ `convert-first`（WPS/旧版二进制/未识别容器）；
 * - 文本层完整 ⇒ `text`；
 * - 文本层缺失但**不是 PDF** ⇒ `convert-first`（进程内无渲染器，需先转格式）；
 * - PDF 整本无文本 ⇒ `render+ocr`（纯扫描件，必须先渲染）；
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
  if (input.textCoverage === 'none') return 'render+ocr';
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
  return names.filter((name) => matcher.test(name)).length;
}

/** 读取本机识别引擎可用性（不发起推理） */
function readEngines(format: DocFormat): DocEngines {
  let vision = false;
  if (hasAiModelCatalogPort()) {
    try {
      vision = Boolean(getAiModelCatalogPort().getTaskModelMap()['vision']);
    } catch (err) {
      // 任务分工映射是**诊断字段**：读不到（组合根尚未初始化）不得让整次概览失败，
      // 如实降为 false 并留日志（不代表"没有视觉模型"，只代表"这一刻读不到配置"）。
      logger.warn('doc_inspect · 任务分工读取失败，vision 按未配置处理', {
        error: String(err),
      });
    }
  }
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
 * 现在按格式分派：只有 PDF 走 `media_pdf_extract`；有进程内文本层且 `file_read` 支持的
 * OOXML 格式走 `file_read`；`.ofd` 进程内**没有正文通道**（只能概览）⇒ 返回 `null`，
 * 由调用方如实说明，而不是给一个必然失败的调用。
 */
function nextCallHint(
  recommend: DocRecommend,
  format: DocFormat,
  filePath: string,
  needsOcrPages: readonly number[] | undefined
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
      // `.ofd` 只有概览能力（OfdExtractor 未暴露正文工具，也没有 ofd→md 转换器）
      if (format === 'ofd') return null;
      // docx / xlsx / pptx：`file_read` 走进程内转换器直出 Markdown 正文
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
          zipNames = ZipArchive.open(handle).names();
          const byEntries = classifyZipEntries(zipNames);
          if (byEntries.format !== 'unrecognized') {
            format = byEntries.format;
            container = byEntries.container;
          }
        }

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
          const extractor =
            format === 'docx' ? new DocxExtractor() : new XlsxExtractor();
          const extracted = await extractor.extract(filePath);
          inspected = {
            textCoverage: extracted.text.trim().length === 0 ? 'none' : 'full',
          };
        } else if (format === 'pptx' || format === 'ofd') {
          const extractor =
            format === 'pptx' ? new PptxExtractor() : new OfdExtractor();
          const extracted = await extractor.extract(filePath);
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
        const nextCall = nextCallHint(
          recommend,
          format,
          filePath,
          inspected.needsOcrPages
        );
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
        ];
        if (nextCall) {
          lines.push(`下一步（可照抄）: ${nextCall}`);
        }
        if (recommend === 'text' && format === 'ofd') {
          lines.push(
            '说明: .ofd 进程内只有概览能力（无正文读取通道）⇒ 请先用外部工具转成 PDF 或 docx，' +
              '再用 media_pdf_extract / file_read 读取正文'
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
        const errorCode =
          explicitCode ??
          (errMsg.includes('不是有效的')
            ? MediaErrorCode.FILE_CORRUPTED
            : MediaErrorCode.PROCESS_FAILED);
        await handleError(err, {
          module: 'media:tool:doc-inspect',
          action: 'execute',
          context: { filePath },
        });
        return failure(
          errMsg,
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
