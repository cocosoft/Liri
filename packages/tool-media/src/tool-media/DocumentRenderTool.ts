// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * DocumentRenderTool — 文档页面渲染（T-11 Phase A，2026-12-18）
 *
 * 让模型能"看版式 / 图表"：把 PDF / PPTX / DOCX / XLSX 的指定页渲染为受管 temp 图片，
 * 返回结构化页清单（`imagePath` 等）与可照抄的下一步（`image_analysis(inputPath=...)`）。
 *
 * 边界：
 * - 只读，不写工作区；产物落 `resolveTempDir()/...`（受 T-08 imagePathGuard 放行）；
 * - 不自动上传云端 / 不自动调视觉模型，由模型决定是否调用 `image_analysis`；
 * - Office 渲染依赖本机 LibreOffice（缺失时结构化 `env_unavailable` + hint，不伪造图）。
 */
import type {
  Tool,
  ToolInfo,
  ToolParam,
} from '@openliri/infra/utils/toolContract/Tool';
import { persistToolResultImages } from '@openliri/infra/media/toolResultImages';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import type {
  ToolFailureKind,
  ToolResultImage,
} from '@openliri/infra/utils/toolContract/ToolResult';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import {
  DocumentRenderError,
  renderDocument,
  type DocumentRenderResult,
  type RenderedDocumentPage,
} from '@openliri/infra/media/doc/renderService';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { resolveReadablePath } from './MediaPathGuard';
import { MediaErrorCode, MEDIA_ERROR_MESSAGES } from './MediaErrorCodes';
import type { MediaToolResult } from './MediaToolResult';
import { MEDIA_DOCUMENT_RENDER_OUTPUT_JSON_SCHEMA } from './mediaOutputSchemas';

const logger = getLogger('media:tool:document-render');

const DOCUMENT_RENDER_PARAMS: ToolParam[] = [
  {
    name: 'file_path',
    type: 'string',
    description:
      'Path to the document (pdf/pptx/docx/xlsx). PDF renders with the built-in renderer; ' +
      'Office formats use LibreOffice Kit when available, otherwise system LibreOffice (soffice)',
    required: true,
  },
  {
    name: 'pageRange',
    type: 'string',
    description:
      'Optional page selection (1-based): "1" / "1-3" / "3-" / "-3" / "1,4,7-9". ' +
      'Omit to render all pages (max 20 pages per call). ' +
      'For xlsx/docx/pptx, selection follows the converted PDF page order ' +
      '(for xlsx sheet/range rendering, use sheet/range with LibreOffice Kit instead)',
    required: false,
  },
  {
    name: 'sheet',
    type: 'string',
    description:
      'Spreadsheet worksheet exact name (xlsx only; requires LibreOffice Kit engine). ' +
      'Renders the sheet data area (or range when provided); cannot be combined with pageRange',
    required: false,
  },
  {
    name: 'range',
    type: 'string',
    description:
      'Optional A1 cell range for xlsx sheet rendering (e.g. "A1:D20"); requires sheet and the ' +
      'LibreOffice Kit engine; cannot be combined with pageRange; rendered images are PNG',
    required: false,
  },
  {
    name: 'dpi',
    type: 'number',
    description:
      'Render DPI (72-300, default 144). Lower DPI for smaller images',
    required: false,
    default: 144,
    minimum: 72,
    maximum: 300,
  },
  {
    name: 'format',
    type: 'string',
    description:
      'Output image format: "jpeg" (default, smaller) or "png" (sharper text)',
    required: false,
    default: 'jpeg',
    enum: ['jpeg', 'png'],
  },
  {
    name: 'attachToContext',
    type: 'boolean',
    description:
      'Attach rendered page images to the tool result for vision-capable models (default false). ' +
      'When the active model/protocol does not support tool-result images, images are omitted and the text nextCallHint still applies',
    required: false,
    default: false,
  },
];

const DOCUMENT_RENDER_DESCRIPTION =
  'Render document pages to images so you can inspect layout/charts visually (read-only). ' +
  'PDF uses the built-in renderer; PPTX/DOCX/XLSX use LibreOffice Kit when available, otherwise LibreOffice headless when installed. ' +
  'Returns page image paths under managed temp plus a copy-pasteable next call (image_analysis with action="vision"). ' +
  'Use after doc_inspect/file_read when text alone cannot answer layout questions; ' +
  'limits: max 20 pages per call, dpi 72-300; Office docs are rendered page-by-page ' +
  'via LibreOffice PDF conversion; with LibreOffice Kit, xlsx can also render a worksheet by sheet name and optional A1 range.';

function mapRenderError(err: DocumentRenderError): {
  code: MediaErrorCode;
  failureKind?: ToolFailureKind;
  hint?: string;
} {
  switch (err.code) {
    case 'RENDER_FILE_NOT_FOUND':
      return {
        code: MediaErrorCode.FILE_NOT_FOUND,
        failureKind: 'not_found',
        hint: err.hint,
      };
    case 'RENDER_UNSUPPORTED_FORMAT':
      return {
        code: MediaErrorCode.FORMAT_UNSUPPORTED,
        failureKind: 'tool_error',
        hint: err.hint,
      };
    case 'RENDER_BACKEND_UNAVAILABLE':
      return {
        code: MediaErrorCode.RENDER_BACKEND_UNAVAILABLE,
        failureKind: 'env_unavailable',
        hint: err.hint,
      };
    case 'RENDER_PAGE_RANGE_INVALID':
      return {
        code: MediaErrorCode.PAGE_RANGE_INVALID,
        failureKind: 'tool_error',
        hint: err.hint,
      };
    case 'RENDER_ENCRYPTED':
    case 'RENDER_CORRUPT':
      return {
        code: MediaErrorCode.FILE_CORRUPTED,
        failureKind: 'tool_error',
        hint: err.hint,
      };
    case 'RENDER_OUTPUT_TOO_LARGE':
      return {
        code: MediaErrorCode.RENDER_OUTPUT_TOO_LARGE,
        failureKind: 'tool_error',
        hint: err.hint,
      };
    case 'RENDER_INPUT_TOO_LARGE':
      return {
        code: MediaErrorCode.RENDER_INPUT_TOO_LARGE,
        failureKind: 'tool_error',
        hint: err.hint,
      };
    case 'RENDER_INVALID_ARGUMENT':
      return {
        code: MediaErrorCode.INVALID_ARGUMENT,
        failureKind: 'invalid_input',
        hint: err.hint,
      };
    case 'RENDER_TIMEOUT':
      return {
        code: MediaErrorCode.TIMEOUT,
        failureKind: 'tool_error',
        hint: err.hint,
      };
    default:
      return {
        code: MediaErrorCode.PROCESS_FAILED,
        failureKind: 'tool_error',
        hint: err.hint,
      };
  }
}

function buildNextCallHint(result: DocumentRenderResult): string {
  const first = result.pages[0];
  if (!first) {
    return '未渲染出页面；请检查 pageRange 是否有效，或用 doc_inspect / file_read 走文本通道。';
  }
  if (result.pages.every((p) => p.blank === true)) {
    return '渲染页全部为空白/透明（可能源文件无内容或渲染后端异常）；请改用 doc_inspect / file_read 核对，不要将空白图当作有效预览。';
  }
  return (
    `若当前模型支持图片输入，可在调用 document_render 时传 attachToContext=true 直接查看页面图；` +
    `也可用 image_analysis(inputPath=${JSON.stringify(first.imagePath)}, action="vision", ` +
    'prompt="检查这页的版式与图表") 查看页面像素；文本/备注仍可用 file_read 读取。'
  );
}

/** T-11 Phase B1：把渲染页转成工具结果图片引用（仅受管 temp 路径，不内联 base64） */
function buildAttachedImages(result: DocumentRenderResult): ToolResultImage[] {
  return result.pages.map((p) => ({
    path: p.imagePath,
    mimeType: p.format === 'png' ? 'image/png' : 'image/jpeg',
    ...(p.width ? { width: p.width } : {}),
    ...(p.height ? { height: p.height } : {}),
  }));
}

/**
 * T-11 Phase B2：attachToContext 时把渲染图持久化到受管媒体目录，
 * 返回改写为持久路径的 pages 与图片引用（文本提示与图片引用保持同源，temp 清理后仍可读）。
 */
async function attachPersistedImages(
  rendered: DocumentRenderResult,
  sessionId: string | undefined
): Promise<{ pages: RenderedDocumentPage[]; images: ToolResultImage[] }> {
  const persisted = await persistToolResultImages(
    buildAttachedImages(rendered),
    {
      sessionId,
    }
  );
  const pages = rendered.pages.map((p) => {
    const mapped = persisted.mapping.get(p.imagePath);
    return mapped && mapped !== p.imagePath ? { ...p, imagePath: mapped } : p;
  });
  return { pages, images: persisted.images };
}

export function createDocumentRenderTool(): Tool {
  return {
    name: 'document_render',
    description: DOCUMENT_RENDER_DESCRIPTION,
    params: DOCUMENT_RENDER_PARAMS,
    aliases: ['doc_render', 'render_document'],
    searchTips: [
      'document',
      'render',
      'page',
      'layout',
      'visual',
      'image',
      'pdf',
      'pptx',
      'docx',
      'xlsx',
      'slide',
      'chart',
    ],
    isEnabled: () => true,
    isReadOnly: () => true,
    isDestructive: () => false,
    isConcurrencySafe: () => true,
    outputJsonSchema: MEDIA_DOCUMENT_RENDER_OUTPUT_JSON_SCHEMA,

    async execute(
      input: Record<string, unknown>,
      context: ToolUseContext
    ): Promise<MediaToolResult> {
      const startTime = Date.now();
      const failure = (
        error: string,
        errorCode: MediaErrorCode,
        failureKind?: ToolFailureKind,
        hint?: string
      ): MediaToolResult => ({
        status: ToolExecutionStatus.FAILURE,
        error,
        ...(failureKind ? { failureKind } : {}),
        executionTime: Date.now() - startTime,
        output: '',
        errorOutput: error,
        metadata: {
          errorCode,
          ...(hint ? { hint } : {}),
        },
        executionId: `document_render_${Date.now()}`,
        toolName: 'document_render',
        timestamp: Date.now(),
      });

      const rawPath =
        typeof input.file_path === 'string' ? input.file_path : '';
      if (!rawPath) {
        return failure(
          'file_path 必填：文档路径（pdf/pptx/docx/xlsx）',
          MediaErrorCode.FILE_NOT_FOUND,
          'not_found'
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

      const pageRange =
        typeof input.pageRange === 'string' && input.pageRange.trim()
          ? input.pageRange.trim()
          : undefined;
      const sheet =
        typeof input.sheet === 'string' && input.sheet.trim()
          ? input.sheet.trim()
          : undefined;
      const range =
        typeof input.range === 'string' && input.range.trim()
          ? input.range.trim()
          : undefined;
      const dpi =
        typeof input.dpi === 'number' && Number.isFinite(input.dpi)
          ? input.dpi
          : undefined;
      // Issue #1538：format 运行期白名单（jpeg/png），非法值不得静默回退默认 jpeg
      const rawFormat =
        typeof input.format === 'string' && input.format.trim() !== ''
          ? input.format.trim().toLowerCase()
          : undefined;
      let format: 'jpeg' | 'png' | undefined;
      if (rawFormat !== undefined) {
        if (rawFormat === 'jpeg') format = 'jpeg';
        else if (rawFormat === 'png') format = 'png';
        else {
          return failure(
            `Unsupported format: ${String(input.format)}`,
            MediaErrorCode.FORMAT_UNSUPPORTED,
            'tool_error'
          );
        }
      }
      const attachToContext = input.attachToContext === true;

      try {
        const rendered = await renderDocument(filePath, {
          pageRange,
          sheet,
          range,
          dpi,
          format,
        });
        const attached = attachToContext
          ? await attachPersistedImages(rendered, context.sessionId)
          : { pages: rendered.pages, images: [] as ToolResultImage[] };
        const pages = attached.pages;
        const attachedImages = attached.images;
        const blankPages = pages
          .filter((p) => p.blank === true)
          .map((p) => p.page);
        const nextCallHint = buildNextCallHint({ ...rendered, pages });
        const missingFonts = rendered.missingFonts ?? [];
        const data = {
          success: true as const,
          format: rendered.format,
          renderer: rendered.renderer,
          pageCount: rendered.pageCount,
          totalPages: rendered.totalPages,
          pages,
          totalBytes: rendered.totalBytes,
          ...(blankPages.length > 0 ? { blankPages } : {}),
          ...(missingFonts.length > 0 ? { missingFonts } : {}),
          nextCallHint,
        };
        const lines = [
          `已渲染 ${rendered.pageCount}/${rendered.totalPages} 页（${rendered.format}，${rendered.renderer}，合计 ${(rendered.totalBytes / 1024).toFixed(1)}KB）`,
          ...pages.map(
            (p) =>
              `第 ${p.page} 页: ${p.imagePath}（${p.format}${p.width && p.height ? `，${p.width}x${p.height}` : ''}，${(p.bytes / 1024).toFixed(1)}KB${p.blank ? '，[空白/透明]' : ''}）`
          ),
          ...(blankPages.length > 0
            ? [
                `检测到空白/透明页图：第 ${blankPages.join(', ')} 页（空白预览不代表真实内容，请检查源文件或渲染后端；不得当作有效预览）`,
              ]
            : []),
          ...(missingFonts.length > 0
            ? [
                `缺失字体：${missingFonts.join(', ')}（渲染可能使用了替代字体，版式可能与原生 Office 不同）`,
              ]
            : []),
          ...(attachedImages.length > 0
            ? [
                `已附 ${attachedImages.length} 张页面图到工具结果（模型/协议支持图片输入时直接可见；否则按下一步提示用 image_analysis）`,
              ]
            : []),
          `下一步（可照抄）: ${nextCallHint}`,
        ];
        const content = lines.join('\n');
        logger.info('Document rendered', {
          filePath,
          format: rendered.format,
          renderer: rendered.renderer,
          pageCount: rendered.pageCount,
          totalBytes: rendered.totalBytes,
        });
        return {
          status: ToolExecutionStatus.SUCCESS,
          data,
          output: content,
          errorOutput: '',
          ...(attachedImages.length > 0 ? { images: attachedImages } : {}),
          metadata: {
            inputPath: filePath,
            format: rendered.format,
            renderer: rendered.renderer,
            pageCount: rendered.pageCount,
            totalBytes: rendered.totalBytes,
            ...(blankPages.length > 0 ? { blankPages } : {}),
            ...(missingFonts.length > 0 ? { missingFonts } : {}),
            ...(attachToContext
              ? {
                  attachToContext: true,
                  attachedImages: attachedImages.length,
                }
              : {}),
          },
          executionTime: Date.now() - startTime,
          executionId: `document_render_${Date.now()}`,
          toolName: 'document_render',
          timestamp: Date.now(),
          content,
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        if (err instanceof DocumentRenderError) {
          const mapped = mapRenderError(err);
          logger.warn('Document render failed', {
            filePath,
            code: err.code,
            message: errMsg,
          });
          return failure(errMsg, mapped.code, mapped.failureKind, mapped.hint);
        }
        await handleError(err, {
          module: 'media:tool:document-render',
          action: 'execute',
          context: { filePath },
        });
        return failure(errMsg, MediaErrorCode.PROCESS_FAILED, 'tool_error');
      }
    },

    getInfo(): ToolInfo {
      return {
        name: 'document_render',
        description: DOCUMENT_RENDER_DESCRIPTION,
        params: DOCUMENT_RENDER_PARAMS,
        aliases: ['doc_render', 'render_document'],
        searchTips: [
          'document',
          'render',
          'page',
          'layout',
          'visual',
          'image',
          'pdf',
          'pptx',
          'docx',
          'xlsx',
          'slide',
          'chart',
        ],
        enabled: true,
        readOnly: true,
        destructive: false,
        concurrencySafe: true,
        deferred: false,
        alwaysLoad: false,
        interruptBehavior: 'block',
        outputJsonSchema: MEDIA_DOCUMENT_RENDER_OUTPUT_JSON_SCHEMA,
      };
    },
  };
}
