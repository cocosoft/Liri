// MIT License
// Copyright (c) 2026 190615273@qq.com

import type {
  Tool,
  ToolInfo,
  ToolParam,
} from '@openliri/infra/utils/toolContract/Tool';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import type { ToolFailureKind } from '@openliri/infra/utils/toolContract/ToolResult';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
// 2026-12-13（方案C）：PDF 抽取是纯读能力 —— 用只读守卫（不限制在媒体目录内），
// 否则 Download/工作区里的 PDF 一律被 `MEDIA_PATH_INSECURE` 拦掉，等于没修。
import { resolveReadablePath } from './MediaPathGuard';
import { MediaErrorCode, MEDIA_ERROR_MESSAGES } from './MediaErrorCodes';
import type { MediaToolResult } from './MediaToolResult';
import { MEDIA_PDF_EXTRACT_OUTPUT_JSON_SCHEMA } from './mediaOutputSchemas';
import { extractPdfPages } from '@openliri/infra/media/pdf/PdfPageExtractor';
import type { ExtractedPage } from '@openliri/infra/media/pdf/PdfPageExtractor';
import {
  isSparseTextPage,
  openPdfTextDocument,
} from '@openliri/infra/media/pdf/PdfTextLayer';
import type {
  PdfTable,
  PdfTextBlock,
  PdfTextPage,
} from '@openliri/infra/media/pdf/PdfTextLayer';
import {
  groupContiguousPages,
  parsePdfPageSelection,
} from '@openliri/infra/media/pdf/PdfPageSelection';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { analyzeImageFileWithCloudVision } from '@openliri/infra/media/vision/cloudVisionService';
import {
  MAX_RENDER_DPI,
  MIN_RENDER_DPI,
} from '@openliri/infra/media/doc/renderService';
import { envFailureKindOf, l2Analyze } from './mediaL2';
import type { OcrResult } from './mediaL2';
import fs from 'fs';

const logger = getLogger('media:tool:pdf-extract');

/** 一次调用返回的字符上限（超出即显式截断，避免把整本书灌进上下文） */
export const DEFAULT_MAX_CHARS = 60000;
/** OCR / 视觉渲染的默认 DPI（100 对 EasyOCR 偏糊） */
export const DEFAULT_RENDER_DPI = 150;
const DEFAULT_LANGUAGES = ['ch_sim', 'en'];
const DEFAULT_VISION_PROMPT =
  '请逐字识别并提取这一页的全部文字；若含表格，请按行列输出。';
/** 告警条数上限（扫描件整本时逐页告警会撑爆上下文） */
const MAX_WARNINGS = 20;

export type PdfExtractMode = 'auto' | 'text' | 'ocr' | 'vision' | 'render';

type PdfPageSource = 'text' | 'ocr' | 'vision' | 'render';

/** 统一出参的逐页结构（`mode=render` 只填图片字段，其余模式填 blocks/tables） */
export interface PdfPageResult {
  pageNumber: number;
  source: PdfPageSource;
  blocks: PdfTextBlock[];
  tables: PdfTable[];
  /** OCR 置信度（仅 `source=ocr`；文本层/云端视觉没有该指标时不返回） */
  confidence?: number;
  charCount: number;
  truncated?: boolean;
  error?: string;
  imagePath?: string;
  format?: string;
  width?: number;
  height?: number;
}

/** 解析 `mode`；非法值返回 `null`（由调用方给出可行动错误） */
export function resolvePdfExtractMode(value: unknown): PdfExtractMode | null {
  if (value === undefined || value === null || value === '') return 'auto';
  const mode = String(value).toLowerCase();
  return mode === 'auto' ||
    mode === 'text' ||
    mode === 'ocr' ||
    mode === 'vision' ||
    mode === 'render'
    ? mode
    : null;
}

/** 一页的字符口径（blocks 文本 + 表格单元），供预算与稀疏判定一致使用 */
export function countPageChars(page: PdfPageResult): number {
  let total = 0;
  for (const block of page.blocks) total += block.text.length;
  for (const table of page.tables) {
    for (const row of table.rows) {
      for (const cell of row) total += cell.length;
    }
  }
  return total;
}

/**
 * 按字符预算截断（纯函数）。
 *
 * 语义（INV-EC-B3「丢弃必须显式」）：截断落在 `blocks` 粒度；被截断的页标
 * `truncated=true`，顶层给 `truncatedAtPage`，**不静默少返回**。
 */
export function applyCharBudget(
  pages: readonly PdfPageResult[],
  maxChars: number
): {
  pages: PdfPageResult[];
  truncated: boolean;
  truncatedAtPage?: number;
} {
  if (!Number.isFinite(maxChars) || maxChars <= 0) {
    return { pages: [...pages], truncated: false };
  }
  const kept: PdfPageResult[] = [];
  let remaining = Math.floor(maxChars);
  let truncated = false;
  let truncatedAtPage: number | undefined;

  for (const page of pages) {
    if (remaining <= 0) {
      truncated = true;
      truncatedAtPage = page.pageNumber;
      break;
    }
    const size = countPageChars(page);
    if (size <= remaining) {
      kept.push(page);
      remaining -= size;
      continue;
    }
    const blocks: PdfTextBlock[] = [];
    let used = 0;
    for (const block of page.blocks) {
      const room = remaining - used;
      if (room <= 0) break;
      if (block.text.length <= room) {
        blocks.push(block);
        used += block.text.length;
      } else {
        blocks.push({ text: block.text.slice(0, room), bbox: block.bbox });
        used += room;
      }
    }
    // Issue #1530：blocks 分配后，剩余预算按整行保留表格（表头优先，放不下的行截断）
    const tables: PdfTable[] = [];
    for (const table of page.tables) {
      if (table.rows.length === 0) continue;
      const keptRows: string[][] = [];
      for (const row of table.rows) {
        const rowChars = row.reduce((sum, cell) => sum + cell.length, 0);
        if (used + rowChars > remaining) break;
        keptRows.push(row);
        used += rowChars;
      }
      if (keptRows.length === 0) continue;
      tables.push({ ...table, rows: keptRows });
    }
    kept.push({
      ...page,
      blocks,
      tables,
      charCount: used,
      truncated: true,
    });
    truncated = true;
    truncatedAtPage = page.pageNumber;
    break;
  }

  return {
    pages: kept,
    truncated,
    ...(truncatedAtPage !== undefined ? { truncatedAtPage } : {}),
  };
}

/**
 * 稀疏页未能取到文字时的兜底文案（INV-EC-O2：失败如实归因）。
 *
 * 三种情形必须说清是**哪一种**，不能一律说成「引擎不可用」：
 *  - 云端视觉给了错误 ⇒ 原样透出；
 *  - OCR **跑了**但这页确实没字（纯图形/空白页）⇒ 明说「未识别到文字」；
 *  - OCR 未跑/不可用 ⇒ 提示可用 `allowCloudUpload=true`（可照抄，INV-EC-A4）。
 */
export function sparsePageFallbackError(input: {
  pageNumber: number;
  cloudError?: string;
  ocrRanButEmpty: boolean;
}): string {
  if (input.cloudError !== undefined) {
    return (
      `${input.cloudError}；请勿对同一页重复调用云端视觉，可改用 document_render 渲染后直接看图，` +
      '或 image_analysis(action="vision") 查看该页'
    );
  }
  return input.ocrRanButEmpty
    ? `第 ${input.pageNumber} 页 OCR 已执行但未识别到文字（该页可能是纯图形/空白页）；` +
        '请勿重复调大 DPI 重试 OCR，可改用 mode="vision"（allowCloudUpload=true，需审批）' +
        '或 mode="render" 后用 image_analysis 查看该页'
    : '本机 OCR 未返回文本或不可用；可改用 document_render 渲染后直接看图，或显式传 allowCloudUpload=true 走云端视觉';
}

/**
 * 整次调用没有提取到任何文本时的可行动归因（2026-12-19）。
 *
 * 真机 `session_mxt3fwyt6ff4c5c202`：扫描件 `mode=auto` 全页 OCR 空/不可用时只回
 * 「未从所选页面提取到任何文本」⇒ 模型不知道下一步该渲染看图还是显式外传，转而
 * 反复试 `file_read` / `file_convert` / Python 脚本。这里按原因分型并给出可照抄
 * 替代通道（INV-EC-O2 / INV-EC-A4）。
 */
export function emptyPdfExtractionError(input: {
  mode: string;
  cloudError?: string;
  ocrRanButEmpty: boolean;
  ocrUnavailable: boolean;
}): string {
  const cause =
    input.cloudError !== undefined
      ? input.cloudError
      : input.ocrUnavailable
        ? '所选页面没有可用文本层，且本机 OCR 不可用（未外传）'
        : input.ocrRanButEmpty
          ? '所选页面文本层为空，且本机 OCR 已执行但未识别到文字（可能是纯图形/空白页）'
          : input.mode === 'text'
            ? '所选页面没有可用文本层（扫描件 / 纯图片版式）'
            : '未从所选页面提取到任何文本';
  return (
    `${cause}；请勿重复调用同一通道重试；可改用 ` +
    'document_render(file_path=..., attachToContext=true) 渲染后直接看图，' +
    '或 media_pdf_extract(input=..., mode="vision", allowCloudUpload=true) 走云端视觉（需审批）'
  );
}

/** issue #2374：auto 模式稀疏页告警文案（按是否实际尝试云端视觉如实归因） */
export function buildAutoSparseFallbackWarning(input: {
  pageNumber: number;
  pdfPath: string;
  cloudVisionEnabled: boolean;
  cloudError?: string;
}): string {
  const renderHint = `可改用 document_render(file_path=${JSON.stringify(input.pdfPath)}, attachToContext=true) 渲染后直接看图`;
  if (input.cloudVisionEnabled) {
    return (
      `第 ${input.pageNumber} 页文本层稀疏，已尝试云端视觉但失败：${input.cloudError ?? '未返回文本'}；` +
      `本机 OCR 未返回文本（或不可用）；${renderHint}，或检查云端视觉配置。`
    );
  }
  return (
    `第 ${input.pageNumber} 页文本层稀疏，且本机 OCR 未返回文本（或不可用）；未外传云端：` +
    `${renderHint}，或显式传 allowCloudUpload=true 走云端视觉（需审批）`
  );
}

function escapeTableCell(cell: string): string {
  return cell.replace(/\|/g, '\\|');
}

/** 逐页渲染成模型可直读的文本（表格转 Markdown，页首标注来源） */
export function renderPagesAsText(pages: readonly PdfPageResult[]): string {
  return pages
    .map((page) => {
      const header = `--- 第 ${page.pageNumber} 页（${page.source}${
        page.truncated ? '，已截断' : ''
      }） ---`;
      const body: string[] = [header];
      for (const block of page.blocks) body.push(block.text);
      for (const table of page.tables) {
        if (table.rows.length === 0) continue;
        const head = table.rows[0]!;
        body.push('');
        body.push(`| ${head.map(escapeTableCell).join(' | ')} |`);
        body.push(`| ${head.map(() => '---').join(' | ')} |`);
        for (const row of table.rows.slice(1)) {
          body.push(`| ${row.map(escapeTableCell).join(' | ')} |`);
        }
      }
      if (page.error) body.push(`[错误] ${page.error}`);
      return body.join('\n');
    })
    .join('\n\n');
}

/** EasyOCR 返回多边形 bbox（`[[x,y],…]`）⇒ 统一成 `[x,y,width,height]` */
function polygonToBbox(points: number[][]): [number, number, number, number] {
  const xs = points.map((p) => Number(p[0])).filter(Number.isFinite);
  const ys = points.map((p) => Number(p[1])).filter(Number.isFinite);
  if (xs.length === 0 || ys.length === 0) return [0, 0, 0, 0];
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const maxX = Math.max(...xs);
  const maxY = Math.max(...ys);
  return [minX, minY, Math.max(1, maxX - minX), Math.max(1, maxY - minY)];
}

const PDF_EXTRACT_PARAMS: ToolParam[] = [
  {
    name: 'input',
    type: 'string',
    description: 'PDF file path',
    required: true,
  },
  {
    name: 'mode',
    type: 'string',
    enum: ['auto', 'text', 'ocr', 'vision', 'render'],
    description:
      'auto (default) = read text layer, OCR pages whose text is sparse; ' +
      'text = text layer only; ocr = local EasyOCR (no data leaves the machine); ' +
      'vision = cloud vision model (requires allowCloudUpload=true); ' +
      'render = only render page images',
    required: false,
    default: 'auto',
  },
  {
    name: 'pages',
    type: 'string',
    description:
      'Page selection: "all" (default) / "3" / "3-5" / "5-" / "-3" / "1,4,7-9"',
    required: false,
    default: 'all',
  },
  {
    name: 'maxChars',
    type: 'number',
    description:
      `Max characters returned in one call (default ${DEFAULT_MAX_CHARS}); ` +
      'when exceeded the result is explicitly marked truncated — continue with pages',
    required: false,
    default: DEFAULT_MAX_CHARS,
  },
  {
    name: 'allowCloudUpload',
    type: 'boolean',
    description:
      'Allow sending rendered page images to the cloud vision model (default false: ' +
      'pages never leave the machine; local OCR is used instead)',
    required: false,
    default: false,
  },
  {
    name: 'dpi',
    type: 'number',
    description: `Render DPI for ocr/vision/render (${MIN_RENDER_DPI}-${MAX_RENDER_DPI}, default ${DEFAULT_RENDER_DPI})`,
    required: false,
    default: DEFAULT_RENDER_DPI,
    minimum: MIN_RENDER_DPI,
    maximum: MAX_RENDER_DPI,
  },
  {
    name: 'format',
    type: 'string',
    description: 'Rendered image format (jpeg, png; default jpeg)',
    required: false,
    enum: ['jpeg', 'png'],
    default: 'jpeg',
  },
  {
    name: 'languages',
    type: 'array',
    description: 'OCR languages (default [ch_sim, en])',
    required: false,
    items: { type: 'string' },
  },
  {
    name: 'prompt',
    type: 'string',
    description: 'Prompt override for mode=vision',
    required: false,
  },
];

const TOOL_DESCRIPTION =
  'Extract PDF content page by page: text layer, local OCR, cloud vision, or page images. ' +
  'mode=auto (default) reads the text layer and automatically OCRs pages whose text is sparse; ' +
  'mode=ocr uses local EasyOCR (no upload); mode=vision needs allowCloudUpload=true; ' +
  'mode=render only renders images. Output is structured per page (blocks, tables, confidence).';

export function createPdfExtractTool(): Tool {
  return {
    name: 'media_pdf_extract',
    description: TOOL_DESCRIPTION,
    params: PDF_EXTRACT_PARAMS,
    aliases: ['pdf_extract', 'pdf_extract_pages'],
    searchTips: [
      'pdf',
      'extract',
      'parse',
      'text',
      'ocr',
      'vision',
      'pages',
      'table',
      'render',
      'image',
    ],
    isEnabled: () => true,
    isReadOnly: () => true,
    /**
     * 2026-12-13（单一事实源）：本工具的风险**默认档**由治理表
     * `MEDIA_TOOL_GOVERNANCE`（`riskClass: 'read'`）声明，经 `runtimeToolMeta` +
     * `runtimeToolRiskBridge` 注入权限层 —— 这里**只声明例外**，不再重复写 `read`。
     *
     * - `allowCloudUpload=true` ⇒ `external`（页面图外传，人工确认是第二道闸）
     * - 其余 ⇒ `undefined`（无动态结论，交回静态/运行期声明 ⇒ `read`）
     *
     * 为什么连 `mode=vision`（未开开关）也不升档：该调用**注定被本工具拒绝**，
     * 先发审批卡就成了「批了也跑不了」（INV-EC-A2）。
     */
    riskClassFor: (input) =>
      input.allowCloudUpload === true ? 'external' : undefined,
    isDestructive: () => false,
    isConcurrencySafe: () => true,
    /** U-03（2026-10-20）：模型可见出参结构（逐页 blocks/tables 或图片） */
    outputJsonSchema: MEDIA_PDF_EXTRACT_OUTPUT_JSON_SCHEMA,

    async execute(
      input: Record<string, unknown>,
      context: ToolUseContext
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
        executionId: `pdf_extract_${Date.now()}`,
        toolName: 'media_pdf_extract',
        timestamp: Date.now(),
      });

      const mode = resolvePdfExtractMode(input.mode);
      if (!mode) {
        return failure(
          `mode 取值非法：${String(input.mode)}；支持 auto / text / ocr / vision / render`,
          MediaErrorCode.PROCESS_FAILED
        );
      }
      // 合规前置：云端外传必须**显式**开关；未开关时连文件都不读，直接拒绝。
      const allowCloudUpload = input.allowCloudUpload === true;
      if (mode === 'vision' && !allowCloudUpload) {
        return failure(
          'mode=vision 会把页面图像发送到云端视觉模型。确认允许外传请显式传 allowCloudUpload=true；' +
            '需要本地识别请改用 mode=ocr（本机 EasyOCR，无外传）。',
          MediaErrorCode.CLOUD_UPLOAD_DENIED,
          'permission_denied'
        );
      }

      // issue #2373：format/dpi 运行期严格校验（读取/渲染前）
      let format: 'jpeg' | 'png' = 'jpeg';
      if (
        input.format !== undefined &&
        input.format !== null &&
        input.format !== ''
      ) {
        const normalizedFormat =
          typeof input.format === 'string'
            ? input.format.trim().toLowerCase()
            : '';
        if (normalizedFormat !== 'jpeg' && normalizedFormat !== 'png') {
          return failure(
            `Unsupported format: ${String(input.format)}；仅支持 jpeg / png`,
            MediaErrorCode.PROCESS_FAILED,
            'tool_error'
          );
        }
        format = normalizedFormat;
      }
      let dpi = DEFAULT_RENDER_DPI;
      if (input.dpi !== undefined && input.dpi !== null) {
        const rawDpi = input.dpi;
        if (
          typeof rawDpi !== 'number' ||
          !Number.isFinite(rawDpi) ||
          Math.floor(rawDpi) < MIN_RENDER_DPI ||
          Math.floor(rawDpi) > MAX_RENDER_DPI
        ) {
          return failure(
            `dpi 必须为 ${MIN_RENDER_DPI}-${MAX_RENDER_DPI} 之间的有限数字（当前: ${String(rawDpi)}）`,
            MediaErrorCode.PROCESS_FAILED,
            'tool_error'
          );
        }
        dpi = Math.floor(rawDpi);
      }

      const inPath = typeof input.input === 'string' ? input.input : '';
      if (!inPath) {
        return failure(
          'input 必填：PDF 文件路径',
          MediaErrorCode.FILE_NOT_FOUND
        );
      }
      const safeInput = resolveReadablePath(inPath);
      if (!safeInput.valid) {
        return failure(
          safeInput.error ?? MEDIA_ERROR_MESSAGES[MediaErrorCode.PATH_INSECURE],
          MediaErrorCode.PATH_INSECURE
        );
      }
      const pdfPath = safeInput.path!;
      if (!fs.existsSync(pdfPath)) {
        return failure(
          MEDIA_ERROR_MESSAGES[MediaErrorCode.FILE_NOT_FOUND],
          MediaErrorCode.FILE_NOT_FOUND,
          'not_found'
        );
      }

      const maxChars =
        typeof input.maxChars === 'number' && input.maxChars > 0
          ? Math.floor(input.maxChars)
          : DEFAULT_MAX_CHARS;
      const languages =
        Array.isArray(input.languages) && input.languages.length > 0
          ? input.languages.filter((l): l is string => typeof l === 'string')
          : DEFAULT_LANGUAGES;
      const visionPrompt =
        typeof input.prompt === 'string' && input.prompt.trim().length > 0
          ? input.prompt
          : DEFAULT_VISION_PROMPT;
      const pageSpec =
        typeof input.pages === 'string' ? input.pages : undefined;

      try {
        // ── mode=render：保持既有语义（只出图片） ──
        if (mode === 'render') {
          const renderedPages = await renderPages(
            pdfPath,
            pageSpec,
            dpi,
            format
          );
          const totalSize = renderedPages.reduce((sum, page) => {
            try {
              return sum + fs.statSync(page.imagePath).size;
            } catch {
              return sum;
            }
          }, 0);
          logger.info('PDF pages rendered', {
            input: pdfPath,
            pageCount: renderedPages.length,
          });
          return {
            status: ToolExecutionStatus.SUCCESS,
            data: {
              success: true,
              mode,
              pageCount: renderedPages.length,
              totalSize,
              pages: renderedPages.map((page) => ({
                pageNumber: page.pageNumber,
                source: 'render',
                blocks: [],
                tables: [],
                charCount: 0,
                imagePath: page.imagePath,
                format: page.format,
                ...(page.width !== undefined ? { width: page.width } : {}),
                ...(page.height !== undefined ? { height: page.height } : {}),
              })),
            },
            output: JSON.stringify(renderedPages),
            errorOutput: '',
            metadata: {
              inputPath: pdfPath,
              pageCount: renderedPages.length,
              mode,
            },
            executionTime: Date.now() - startTime,
            outputPath: renderedPages[0]?.imagePath,
            outputSize: totalSize,
            executionId: `pdf_extract_${Date.now()}`,
            toolName: 'media_pdf_extract',
            timestamp: Date.now(),
            content: `PDF 已渲染 ${renderedPages.length} 页`,
          };
        }

        // ── text / ocr / vision / auto：统一走文本层 + 按需 OCR ──
        const doc = await openPdfTextDocument(pdfPath);
        try {
          const selection = parsePdfPageSelection(pageSpec, doc.totalPages);
          const selected = selection.pages;
          if (!selected) {
            return failure(
              selection.error ?? '页码解析失败',
              MediaErrorCode.PAGE_RANGE_INVALID
            );
          }

          const textPages =
            mode === 'ocr' || mode === 'vision'
              ? []
              : await doc.extractPages(selected);
          const textByPage = new Map<number, PdfTextPage>(
            textPages.map((page) => [page.pageNumber, page])
          );

          const visualPages =
            mode === 'ocr' || mode === 'vision'
              ? [...selected]
              : mode === 'auto'
                ? textPages
                    .filter((page) => isSparseTextPage(page))
                    .map((page) => page.pageNumber)
                : [];

          const rendered = await renderPageMap(
            pdfPath,
            visualPages,
            dpi,
            format
          );

          const warnings: string[] = [];
          const results: PdfPageResult[] = [];
          // 云端视觉走共享服务（不再直接依赖 ImageAnalysisTool 工具类，R49）
          const cloudVisionEnabled = allowCloudUpload;
          let ocrUnavailable = false;
          let anyOcrRanButEmpty = false;
          let cloudPages = 0;
          let cloudError: string | undefined;
          // 预算前置：达上限即停止（否则整本扫描件会触发数百页 OCR，几十分钟不返回）
          let accumulatedChars = 0;
          let budgetExhaustedAt: number | undefined;
          const record = (page: PdfPageResult): void => {
            results.push(page);
            accumulatedChars += countPageChars(page);
          };

          for (const pageNumber of selected) {
            if (accumulatedChars >= maxChars) {
              budgetExhaustedAt = pageNumber;
              break;
            }
            const textPage = textByPage.get(pageNumber);
            const needsVisual = visualPages.includes(pageNumber);

            if (!needsVisual && textPage) {
              record({
                pageNumber,
                source: 'text',
                blocks: textPage.blocks,
                tables: textPage.tables,
                charCount: textPage.charCount,
              });
              continue;
            }

            const image = rendered.get(pageNumber);
            if (!image) {
              record({
                pageNumber,
                source: 'text',
                blocks: textPage?.blocks ?? [],
                tables: textPage?.tables ?? [],
                charCount: textPage?.charCount ?? 0,
                error: '页面渲染失败，未能 OCR / 识别本页',
              });
              continue;
            }

            let handled = false;
            // 2026-12-13（真机验收）：OCR **执行了但没识别到文字** ≠ OCR 不可用。
            // 页面可能是纯图形/空白页（如白皮书附录插图页，easyocr 直接跑也是 0 行）；
            // 此前把它当成"引擎不可用"⇒ 整次 mode=ocr 归因 env_unavailable（INV-EC-O2 失真）。
            let ocrRanButEmpty = false;
            if (!ocrUnavailable) {
              try {
                const ocr = await l2Analyze<OcrResult>(
                  'ocr',
                  { image_path: image.imagePath, languages },
                  context.sessionId
                );
                if (ocr === null) {
                  // L2 不可用（熔断）≠「OCR 跑了但没字」——必须如实归因环境层，
                  // 否则上层会误报“OCR 已执行但未识别到文字”（INV-EC-O2）。
                  ocrUnavailable = true;
                  logger.warn(
                    'PdfExtractTool · 本机 OCR 通道不可用（L2 返回空），不自动外传'
                  );
                } else if (ocr.text.trim().length > 0) {
                  const blocks: PdfTextBlock[] = ocr.blocks.map((block) => ({
                    text: block.text,
                    bbox: polygonToBbox(block.bbox),
                  }));
                  record({
                    pageNumber,
                    source: 'ocr',
                    blocks,
                    tables: [],
                    confidence: ocr.confidence,
                    charCount: ocr.text.trim().length,
                    imagePath: image.imagePath,
                    format: image.format,
                    ...(image.width !== undefined
                      ? { width: image.width }
                      : {}),
                    ...(image.height !== undefined
                      ? { height: image.height }
                      : {}),
                  });
                  handled = true;
                } else {
                  // 引擎正常返回、只是这一页没有文字 ⇒ 只影响本页归因，不判整机不可用
                  ocrRanButEmpty = true;
                  anyOcrRanButEmpty = true;
                }
              } catch (error) {
                const envKind = envFailureKindOf(error);
                if (envKind) {
                  ocrUnavailable = true;
                  logger.warn(
                    'PdfExtractTool · 本机 OCR 不可用（环境层），不自动外传',
                    { code: (error as { code?: string }).code }
                  );
                } else {
                  await handleError(error, {
                    module: 'media:tool:pdf-extract',
                    action: 'ocr',
                  });
                  ocrUnavailable = true;
                }
              }
            }
            if (handled) continue;

            if (cloudVisionEnabled) {
              const vision = await analyzeImageFileWithCloudVision({
                filePath: image.imagePath,
                prompt: visionPrompt,
                purpose: 'ocr',
              });
              if (vision.success && vision.description.trim().length > 0) {
                cloudPages++;
                record({
                  pageNumber,
                  source: 'vision',
                  blocks: [{ text: vision.description, bbox: [0, 0, 0, 0] }],
                  tables: [],
                  charCount: vision.description.trim().length,
                  imagePath: image.imagePath,
                  format: image.format,
                });
                continue;
              }
              cloudError = vision.error ?? '云端视觉识别未返回文本';
            }

            // 兜底：保留文本层（auto）；ocr/vision 模式如实报错
            const fallbackCharCount = textPage?.charCount ?? 0;
            const fallback: PdfPageResult = {
              pageNumber,
              source: 'text',
              blocks: textPage?.blocks ?? [],
              tables: textPage?.tables ?? [],
              charCount: fallbackCharCount,
            };
            if (mode === 'auto') {
              warnings.push(
                buildAutoSparseFallbackWarning({
                  pageNumber,
                  pdfPath,
                  cloudVisionEnabled,
                  cloudError,
                })
              );
            } else {
              fallback.error = sparsePageFallbackError({
                pageNumber,
                cloudError,
                ocrRanButEmpty,
              });
            }
            record(fallback);
          }

          if (warnings.length > MAX_WARNINGS) {
            const omitted = warnings.length - MAX_WARNINGS;
            warnings.length = MAX_WARNINGS;
            warnings.push(
              `……另有 ${omitted} 页同类告警（文本层稀疏且未获得有效文本），已省略`
            );
          }

          const withContent = results.filter(
            (page) => countPageChars(page) > 0 && !page.error
          );
          if (withContent.length === 0) {
            const reason =
              results.find((page) => page.error)?.error ??
              emptyPdfExtractionError({
                mode,
                cloudError,
                ocrRanButEmpty: anyOcrRanButEmpty,
                ocrUnavailable,
              });
            return failure(
              reason,
              ocrUnavailable
                ? MediaErrorCode.OCR_UNAVAILABLE
                : MediaErrorCode.PROCESS_FAILED,
              ocrUnavailable ? 'env_unavailable' : undefined
            );
          }

          const budgeted = applyCharBudget(results, maxChars);
          const truncated =
            budgeted.truncated || budgetExhaustedAt !== undefined;
          const truncatedAtPage = budgeted.truncatedAtPage ?? budgetExhaustedAt;
          const text = renderPagesAsText(budgeted.pages);
          const output = truncated
            ? `${text}\n\n[已截断：达 maxChars=${maxChars}（第 ${truncatedAtPage} 页）；可用 pages 继续读取后续页]`
            : text;

          logger.info('PDF extracted', {
            input: pdfPath,
            mode,
            pages: budgeted.pages.length,
            totalPages: doc.totalPages,
            ocrPages: results.filter((page) => page.source === 'ocr').length,
            cloudPages,
          });

          const firstImage = results.find((page) => page.imagePath)?.imagePath;
          return {
            status: ToolExecutionStatus.SUCCESS,
            data: {
              success: true,
              mode,
              totalPages: doc.totalPages,
              pageCount: budgeted.pages.length,
              cloudUpload: cloudPages > 0,
              truncated,
              ...(truncatedAtPage !== undefined ? { truncatedAtPage } : {}),
              ...(warnings.length > 0 ? { warnings } : {}),
              pages: budgeted.pages,
            },
            output,
            errorOutput: '',
            metadata: {
              inputPath: pdfPath,
              mode,
              pageCount: budgeted.pages.length,
              cloudPages,
            },
            executionTime: Date.now() - startTime,
            ...(firstImage ? { outputPath: firstImage } : {}),
            executionId: `pdf_extract_${Date.now()}`,
            toolName: 'media_pdf_extract',
            timestamp: Date.now(),
            content: `PDF 已提取 ${budgeted.pages.length} 页（${mode}）`,
          };
        } finally {
          await doc.close();
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const errorCode = errMsg.includes('不存在')
          ? MediaErrorCode.FILE_NOT_FOUND
          : errMsg.includes('密码') || errMsg.includes('损坏')
            ? MediaErrorCode.FILE_CORRUPTED
            : MediaErrorCode.PROCESS_FAILED;
        await handleError(err, {
          module: 'media:tool:pdf-extract',
          action: mode,
          context: { input: pdfPath },
        });
        return failure(errMsg, errorCode);
      }
    },

    getInfo(): ToolInfo {
      return {
        name: 'media_pdf_extract',
        description: TOOL_DESCRIPTION,
        params: PDF_EXTRACT_PARAMS,
        aliases: ['pdf_extract', 'pdf_extract_pages'],
        searchTips: [
          'pdf',
          'extract',
          'parse',
          'text',
          'ocr',
          'vision',
          'pages',
          'table',
          'render',
          'image',
        ],
        enabled: true,
        readOnly: true,
        destructive: false,
        concurrencySafe: true,
        deferred: false,
        alwaysLoad: false,
        interruptBehavior: 'block',
        outputJsonSchema: MEDIA_PDF_EXTRACT_OUTPUT_JSON_SCHEMA,
      };
    },
  };
}

/** 按整本渲染（`pages` 缺省）或按连续段渲染 */
async function renderPages(
  pdfPath: string,
  pageSpec: string | undefined,
  dpi: number,
  format: 'jpeg' | 'png'
): Promise<ExtractedPage[]> {
  const spec = (pageSpec ?? '').trim().toLowerCase();
  if (spec === '' || spec === 'all' || spec === '*') {
    const pages = await extractPdfPages(pdfPath, { dpi, format });
    return pages.sort((a, b) => a.pageNumber - b.pageNumber);
  }
  // 渲染模式同样需要总页数来解析 "5-"/"-3"：借文本层句柄读 numPages（只加载结构，不抽文本）
  const doc = await openPdfTextDocument(pdfPath);
  try {
    const selection = parsePdfPageSelection(spec, doc.totalPages);
    if (!selection.pages) {
      throw new Error(selection.error ?? '页码解析失败');
    }
    return renderSelectedPages(pdfPath, selection.pages, dpi, format);
  } finally {
    await doc.close();
  }
}

async function renderSelectedPages(
  pdfPath: string,
  pages: readonly number[],
  dpi: number,
  format: 'jpeg' | 'png'
): Promise<ExtractedPage[]> {
  const out: ExtractedPage[] = [];
  for (const group of groupContiguousPages(pages)) {
    const rendered = await extractPdfPages(pdfPath, {
      startPage: group.start,
      endPage: group.end,
      dpi,
      format,
    });
    out.push(...rendered);
  }
  return out.sort((a, b) => a.pageNumber - b.pageNumber);
}

async function renderPageMap(
  pdfPath: string,
  pages: readonly number[],
  dpi: number,
  format: 'jpeg' | 'png'
): Promise<Map<number, ExtractedPage>> {
  const map = new Map<number, ExtractedPage>();
  if (pages.length === 0) return map;
  for (const page of await renderSelectedPages(pdfPath, pages, dpi, format)) {
    map.set(page.pageNumber, page);
  }
  return map;
}
