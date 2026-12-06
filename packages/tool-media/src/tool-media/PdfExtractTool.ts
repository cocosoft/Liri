// MIT License
// Copyright (c) 2026 190615273@qq.com

import type {
  Tool,
  ToolParam,
  ToolInfo,
} from '@openliri/infra/utils/toolContract/Tool';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { resolveSafePath } from './MediaPathGuard';
import { MediaErrorCode, MEDIA_ERROR_MESSAGES } from './MediaErrorCodes';
import type { MediaToolResult } from './MediaToolResult';
import { MEDIA_PDF_EXTRACT_OUTPUT_JSON_SCHEMA } from './mediaOutputSchemas';
import { extractPdfPages } from '@openliri/infra/media/pdf/PdfPageExtractor';
import type { PdfExtractOptions } from '@openliri/infra/media/pdf/PdfPageExtractor';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import fs from 'fs';

const logger = getLogger('media:tool:pdf-extract');

export function createPdfExtractTool(): Tool {
  return {
    name: 'media_pdf_extract',
    // 2026-12-06：明确"只把页面渲染成图片"——旧文案 `Extract pages ...` 被模型理解成
    // "提取文本"，真正读取文字请用 file_read（PDF 自动转 Markdown）。
    description:
      'Render PDF pages to images (not text extraction; use file_read for PDF text/markdown)',
    params: [
      {
        name: 'input',
        type: 'string',
        description: 'Input PDF path',
        required: true,
      },
      {
        name: 'startPage',
        type: 'number',
        description: 'Start page number (1-based)',
        required: false,
      },
      {
        name: 'endPage',
        type: 'number',
        description: 'End page number (inclusive)',
        required: false,
      },
      {
        name: 'dpi',
        type: 'number',
        description: 'DPI for output images (default 100)',
        required: false,
      },
      {
        name: 'format',
        type: 'string',
        description: 'Output format (jpeg, png, default jpeg)',
        required: false,
      },
    ],
    aliases: ['pdf_extract', 'pdf_extract_pages'],
    searchTips: ['pdf', 'render', 'pages', 'image'],
    isEnabled: () => true,
    isReadOnly: () => true,
    isDestructive: () => false,
    isConcurrencySafe: () => true,
    /** U-03（2026-10-20）：模型可见出参结构（逐页图片） */
    outputJsonSchema: MEDIA_PDF_EXTRACT_OUTPUT_JSON_SCHEMA,

    async execute(
      input: Record<string, unknown>,
      _context: ToolUseContext
    ): Promise<MediaToolResult> {
      const startTime = Date.now();
      const inPath = input.input as string;

      const safeInput = resolveSafePath(inPath);
      if (!safeInput.valid) {
        return {
          status: ToolExecutionStatus.FAILURE,
          error: safeInput.error,
          executionTime: Date.now() - startTime,
          output: '',
          errorOutput: safeInput.error!,
          metadata: { errorCode: MediaErrorCode.PATH_INSECURE },
          executionId: `pdf_extract_${Date.now()}`,
          toolName: 'media_pdf_extract',
          timestamp: Date.now(),
        };
      }

      if (!fs.existsSync(safeInput.path!)) {
        return {
          status: ToolExecutionStatus.FAILURE,
          error: MEDIA_ERROR_MESSAGES[MediaErrorCode.FILE_NOT_FOUND],
          executionTime: Date.now() - startTime,
          output: '',
          errorOutput: MEDIA_ERROR_MESSAGES[MediaErrorCode.FILE_NOT_FOUND],
          metadata: { errorCode: MediaErrorCode.FILE_NOT_FOUND },
          executionId: `pdf_extract_${Date.now()}`,
          toolName: 'media_pdf_extract',
          timestamp: Date.now(),
        };
      }

      try {
        const options: Record<string, unknown> = {};
        if (input.startPage !== undefined)
          options.startPage = input.startPage as number;
        if (input.endPage !== undefined)
          options.endPage = input.endPage as number;
        if (input.dpi !== undefined) options.dpi = input.dpi as number;
        if (input.format !== undefined) options.format = input.format as string;

        const pages = await extractPdfPages(
          safeInput.path!,
          options as PdfExtractOptions
        );

        const totalSize = pages.reduce((sum, p) => {
          try {
            return sum + fs.statSync(p.imagePath).size;
          } catch {
            return sum;
          }
        }, 0);

        logger.info('PDF pages extracted', {
          input: safeInput.path,
          pageCount: pages.length,
        });
        return {
          status: ToolExecutionStatus.SUCCESS,
          // U-03（2026-10-20）：结构化出参（与 MEDIA_PDF_EXTRACT_OUTPUT_JSON_SCHEMA 键集一致）
          data: {
            success: true,
            pageCount: pages.length,
            totalSize,
            pages,
          },
          output: JSON.stringify(pages),
          errorOutput: '',
          metadata: {
            inputPath: safeInput.path,
            pageCount: pages.length,
            pages,
          },
          executionTime: Date.now() - startTime,
          outputPath: pages[0]?.imagePath,
          outputSize: totalSize,
          executionId: `pdf_extract_${Date.now()}`,
          toolName: 'media_pdf_extract',
          timestamp: Date.now(),
          content: `PDF 已提取 ${pages.length} 页`,
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const errorCode = errMsg.includes('不存在')
          ? MediaErrorCode.FILE_NOT_FOUND
          : errMsg.includes('密码') || errMsg.includes('损坏')
            ? MediaErrorCode.FILE_CORRUPTED
            : MediaErrorCode.PROCESS_FAILED;

        await handleError(err, {
          module: 'media:tool:pdf-extract',
          action: 'execute',
          context: { input: safeInput.path },
        });
        return {
          status: ToolExecutionStatus.FAILURE,
          error: errMsg,
          executionTime: Date.now() - startTime,
          output: '',
          errorOutput: errMsg,
          metadata: { errorCode },
          executionId: `pdf_extract_${Date.now()}`,
          toolName: 'media_pdf_extract',
          timestamp: Date.now(),
        };
      }
    },

    getInfo(): ToolInfo {
      return {
        name: 'media_pdf_extract',
        description:
          'Render PDF pages to images (not text extraction; use file_read for PDF text/markdown)',
        params: [
          {
            name: 'input',
            type: 'string',
            description: 'Input PDF path',
            required: true,
          },
          {
            name: 'startPage',
            type: 'number',
            description: 'Start page number (1-based)',
            required: false,
          },
          {
            name: 'endPage',
            type: 'number',
            description: 'End page number (inclusive)',
            required: false,
          },
          {
            name: 'dpi',
            type: 'number',
            description: 'DPI for output images (default 100)',
            required: false,
          },
          {
            name: 'format',
            type: 'string',
            description: 'Output format (jpeg, png, default jpeg)',
            required: false,
          },
        ],
        aliases: ['pdf_extract', 'pdf_extract_pages'],
        searchTips: ['pdf', 'render', 'pages', 'image'],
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
