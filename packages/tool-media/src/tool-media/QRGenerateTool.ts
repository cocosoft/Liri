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
import { MEDIA_FILE_OUTPUT_JSON_SCHEMA } from './mediaOutputSchemas';
import { qrCodeManager } from '@openliri/infra/media/qr/QRCodeManager';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import fs from 'fs';
import { dirname } from 'path';

const logger = getLogger('media:tool:qr-generate');

export function createQRGenerateTool(): Tool {
  return {
    name: 'media_qr_generate',
    description: 'Generate a QR code image from text',
    params: [
      {
        name: 'text',
        type: 'string',
        description: 'Text to encode in QR code',
        required: true,
      },
      {
        name: 'output',
        type: 'string',
        description: 'Output image path',
        required: true,
      },
      {
        name: 'size',
        type: 'number',
        description: 'QR code size in pixels',
        required: false,
      },
      {
        name: 'format',
        type: 'string',
        enum: ['png', 'svg'],
        description: 'Output format (png, svg)',
        required: false,
      },
    ],
    aliases: ['qr_generate', 'qr_create'],
    searchTips: ['qr', 'generate', 'barcode'],
    isEnabled: () => true,
    isReadOnly: () => false,
    isDestructive: () => false,
    isConcurrencySafe: () => true,
    /** U-03（2026-10-20）：模型可见出参结构（单文件产出族；无 originalSize） */
    outputJsonSchema: MEDIA_FILE_OUTPUT_JSON_SCHEMA,

    async execute(
      input: Record<string, unknown>,
      _context: ToolUseContext
    ): Promise<MediaToolResult> {
      const startTime = Date.now();
      const text = input.text as string;
      const outPath = input.output as string;

      if (!text || typeof text !== 'string') {
        return {
          status: ToolExecutionStatus.FAILURE,
          error: 'text 参数不能为空',
          executionTime: Date.now() - startTime,
          output: '',
          errorOutput: 'text 参数不能为空',
          metadata: { errorCode: MediaErrorCode.PROCESS_FAILED },
          executionId: `qr_gen_${Date.now()}`,
          toolName: 'media_qr_generate',
          timestamp: Date.now(),
        };
      }

      const safeOutput = resolveSafePath(outPath);
      if (!safeOutput.valid) {
        return {
          status: ToolExecutionStatus.FAILURE,
          error: safeOutput.error,
          executionTime: Date.now() - startTime,
          output: '',
          errorOutput: safeOutput.error!,
          metadata: { errorCode: MediaErrorCode.PATH_INSECURE },
          executionId: `qr_gen_${Date.now()}`,
          toolName: 'media_qr_generate',
          timestamp: Date.now(),
        };
      }

      try {
        // Issue #1525：format 运行期白名单（png/svg），未传时按输出扩展名推断
        const rawFormat =
          typeof input.format === 'string' && input.format.trim() !== ''
            ? input.format.trim().toLowerCase()
            : undefined;
        let explicitFormat: 'png' | 'svg' | undefined;
        if (rawFormat !== undefined) {
          if (rawFormat === 'png') explicitFormat = 'png';
          else if (rawFormat === 'svg') explicitFormat = 'svg';
          else {
            const message = `Unsupported format: ${String(input.format)}`;
            return {
              status: ToolExecutionStatus.FAILURE,
              failureKind: 'tool_error',
              error: message,
              executionTime: Date.now() - startTime,
              output: '',
              errorOutput: message,
              metadata: { errorCode: MediaErrorCode.PROCESS_FAILED },
              executionId: `qr_gen_${Date.now()}`,
              toolName: 'media_qr_generate',
              timestamp: Date.now(),
            };
          }
        }
        const format =
          explicitFormat ??
          (safeOutput.path!.toLowerCase().endsWith('.svg') ? 'svg' : 'png');
        const options: Record<string, unknown> = { format };
        if (input.size !== undefined) options.size = input.size as number;

        // Issue #1528：qrencode 不会自动创建父目录，生成前先确保输出目录存在
        const outputDir = dirname(safeOutput.path!);
        if (!fs.existsSync(outputDir)) {
          fs.mkdirSync(outputDir, { recursive: true });
        }

        const success = await qrCodeManager.generate(
          text,
          safeOutput.path!,
          options as Record<string, unknown>
        );
        if (!success) {
          return {
            status: ToolExecutionStatus.FAILURE,
            error: MEDIA_ERROR_MESSAGES[MediaErrorCode.PROCESS_FAILED],
            executionTime: Date.now() - startTime,
            output: '',
            errorOutput: MEDIA_ERROR_MESSAGES[MediaErrorCode.PROCESS_FAILED],
            metadata: { errorCode: MediaErrorCode.PROCESS_FAILED },
            executionId: `qr_gen_${Date.now()}`,
            toolName: 'media_qr_generate',
            timestamp: Date.now(),
          };
        }

        const outputSize = fs.existsSync(safeOutput.path!)
          ? fs.statSync(safeOutput.path!).size
          : 0;
        logger.info('QR code generated', {
          output: safeOutput.path,
          size: outputSize,
        });
        return {
          status: ToolExecutionStatus.SUCCESS,
          // U-03（2026-10-20）：结构化出参（与 MEDIA_FILE_OUTPUT_JSON_SCHEMA 键集一致）
          data: {
            success: true,
            filePath: safeOutput.path!,
            processedSize: outputSize,
          },
          output: JSON.stringify({ outputPath: safeOutput.path, outputSize }),
          errorOutput: '',
          metadata: { outputPath: safeOutput.path },
          executionTime: Date.now() - startTime,
          outputPath: safeOutput.path,
          outputSize,
          executionId: `qr_gen_${Date.now()}`,
          toolName: 'media_qr_generate',
          timestamp: Date.now(),
          content: `QR 码已生成: ${safeOutput.path}`,
        };
      } catch (err) {
        await handleError(err, {
          module: 'media:tool:qr-generate',
          action: 'execute',
          context: { text },
        });
        return {
          status: ToolExecutionStatus.FAILURE,
          error: err instanceof Error ? err.message : String(err),
          executionTime: Date.now() - startTime,
          output: '',
          errorOutput: String(err),
          metadata: { errorCode: MediaErrorCode.PROCESS_FAILED },
          executionId: `qr_gen_${Date.now()}`,
          toolName: 'media_qr_generate',
          timestamp: Date.now(),
        };
      }
    },

    getInfo(): ToolInfo {
      return {
        name: 'media_qr_generate',
        description: 'Generate a QR code image from text',
        params: [
          {
            name: 'text',
            type: 'string',
            description: 'Text to encode in QR code',
            required: true,
          },
          {
            name: 'output',
            type: 'string',
            description: 'Output image path',
            required: true,
          },
          {
            name: 'size',
            type: 'number',
            description: 'QR code size in pixels',
            required: false,
          },
          {
            name: 'format',
            type: 'string',
            enum: ['png', 'svg'],
            description: 'Output format (png, svg)',
            required: false,
          },
        ],
        aliases: ['qr_generate', 'qr_create'],
        searchTips: ['qr', 'generate', 'barcode'],
        enabled: true,
        readOnly: false,
        destructive: false,
        concurrencySafe: true,
        deferred: false,
        alwaysLoad: false,
        interruptBehavior: 'block',
        outputJsonSchema: MEDIA_FILE_OUTPUT_JSON_SCHEMA,
      };
    },
  };
}
