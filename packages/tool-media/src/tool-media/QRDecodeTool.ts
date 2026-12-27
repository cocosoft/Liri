// MIT License
// Copyright (c) 2026 190615273@qq.com

import type {
  Tool,
  ToolParam,
  ToolInfo,
} from '@openliri/infra/utils/toolContract/Tool';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { resolveReadablePath } from './MediaPathGuard';
import { MediaErrorCode, MEDIA_ERROR_MESSAGES } from './MediaErrorCodes';
import type { MediaToolResult } from './MediaToolResult';
import { MEDIA_QR_DECODE_OUTPUT_JSON_SCHEMA } from './mediaOutputSchemas';
import { qrCodeManager } from '@openliri/infra/media/qr/QRCodeManager';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import fs from 'fs';

const logger = getLogger('media:tool:qr-decode');

export function createQRDecodeTool(): Tool {
  return {
    name: 'media_qr_decode',
    description: 'Decode a QR code from an image file',
    params: [
      {
        name: 'input',
        type: 'string',
        description: 'Image path containing QR code',
        required: true,
      },
    ],
    aliases: ['qr_decode', 'qr_read'],
    searchTips: ['qr', 'decode', 'barcode', 'scan'],
    isEnabled: () => true,
    isReadOnly: () => true,
    isDestructive: () => false,
    isConcurrencySafe: () => true,
    /** U-03（2026-10-20）：模型可见出参结构（解码文本） */
    outputJsonSchema: MEDIA_QR_DECODE_OUTPUT_JSON_SCHEMA,

    async execute(
      input: Record<string, unknown>,
      _context: ToolUseContext
    ): Promise<MediaToolResult> {
      const startTime = Date.now();
      const inPath = input.input as string;

      const safeInput = resolveReadablePath(inPath);
      if (!safeInput.valid) {
        return {
          status: ToolExecutionStatus.FAILURE,
          error: safeInput.error,
          executionTime: Date.now() - startTime,
          output: '',
          errorOutput: safeInput.error!,
          metadata: { errorCode: MediaErrorCode.PATH_INSECURE },
          executionId: `qr_dec_${Date.now()}`,
          toolName: 'media_qr_decode',
          timestamp: Date.now(),
        };
      }

      // Issue #1534：必须校验常规文件；目录输入不应传给 zbarimg 解码
      let inputStat: fs.Stats;
      try {
        inputStat = fs.statSync(safeInput.path!);
      } catch {
        return {
          status: ToolExecutionStatus.FAILURE,
          error: MEDIA_ERROR_MESSAGES[MediaErrorCode.FILE_NOT_FOUND],
          executionTime: Date.now() - startTime,
          output: '',
          errorOutput: MEDIA_ERROR_MESSAGES[MediaErrorCode.FILE_NOT_FOUND],
          metadata: { errorCode: MediaErrorCode.FILE_NOT_FOUND },
          executionId: `qr_dec_${Date.now()}`,
          toolName: 'media_qr_decode',
          timestamp: Date.now(),
        };
      }
      if (!inputStat.isFile()) {
        const message = `不是文件：${safeInput.path}`;
        return {
          status: ToolExecutionStatus.FAILURE,
          failureKind: 'not_found',
          error: message,
          executionTime: Date.now() - startTime,
          output: '',
          errorOutput: message,
          metadata: { errorCode: MediaErrorCode.FILE_NOT_FOUND },
          executionId: `qr_dec_${Date.now()}`,
          toolName: 'media_qr_decode',
          timestamp: Date.now(),
        };
      }

      try {
        const decoded = await qrCodeManager.decode(safeInput.path!);
        if (decoded === null) {
          return {
            status: ToolExecutionStatus.FAILURE,
            error: MEDIA_ERROR_MESSAGES[MediaErrorCode.PROCESS_FAILED],
            executionTime: Date.now() - startTime,
            output: '',
            errorOutput: MEDIA_ERROR_MESSAGES[MediaErrorCode.PROCESS_FAILED],
            metadata: { errorCode: MediaErrorCode.PROCESS_FAILED },
            executionId: `qr_dec_${Date.now()}`,
            toolName: 'media_qr_decode',
            timestamp: Date.now(),
          };
        }

        logger.info('QR code decoded', {
          input: safeInput.path,
          length: decoded.length,
        });
        return {
          status: ToolExecutionStatus.SUCCESS,
          // U-03（2026-10-20）：结构化出参（与 MEDIA_QR_DECODE_OUTPUT_JSON_SCHEMA 键集一致）
          data: { success: true, text: decoded },
          output: decoded,
          errorOutput: '',
          metadata: { inputPath: safeInput.path },
          executionTime: Date.now() - startTime,
          executionId: `qr_dec_${Date.now()}`,
          toolName: 'media_qr_decode',
          timestamp: Date.now(),
          content: decoded,
        };
      } catch (err) {
        await handleError(err, {
          module: 'media:tool:qr-decode',
          action: 'execute',
          context: { input: safeInput.path },
        });
        return {
          status: ToolExecutionStatus.FAILURE,
          error: err instanceof Error ? err.message : String(err),
          executionTime: Date.now() - startTime,
          output: '',
          errorOutput: String(err),
          metadata: { errorCode: MediaErrorCode.PROCESS_FAILED },
          executionId: `qr_dec_${Date.now()}`,
          toolName: 'media_qr_decode',
          timestamp: Date.now(),
        };
      }
    },

    getInfo(): ToolInfo {
      return {
        name: 'media_qr_decode',
        description: 'Decode a QR code from an image file',
        params: [
          {
            name: 'input',
            type: 'string',
            description: 'Image path containing QR code',
            required: true,
          },
        ],
        aliases: ['qr_decode', 'qr_read'],
        searchTips: ['qr', 'decode', 'barcode', 'scan'],
        enabled: true,
        readOnly: true,
        destructive: false,
        concurrencySafe: true,
        deferred: false,
        alwaysLoad: false,
        interruptBehavior: 'block',
        outputJsonSchema: MEDIA_QR_DECODE_OUTPUT_JSON_SCHEMA,
      };
    },
  };
}
