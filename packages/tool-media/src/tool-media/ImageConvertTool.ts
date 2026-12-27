// MIT License
// Copyright (c) 2026 190615273@qq.com

import type {
  Tool,
  ToolParam,
  ToolInfo,
} from '@openliri/infra/utils/toolContract/Tool';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { IMAGE_PROCESS_OUTPUT_JSON_SCHEMA } from './mediaOutputSchemas';
import { resolveReadablePath, resolveSafePath } from './MediaPathGuard';
import { MediaErrorCode, MEDIA_ERROR_MESSAGES } from './MediaErrorCodes';
import type { MediaToolResult } from './MediaToolResult';
import { imageProcessor } from '@openliri/infra/media/image/ImageProcessor';
import type { ImageFormat } from '@openliri/infra/media/image/ImageProcessor';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';

const logger = getLogger('media:tool:convert');

export function createImageConvertTool(): Tool {
  return {
    name: 'media_image_convert',
    description: 'Convert image format (e.g. PNG to JPEG, WebP to PNG)',
    params: [
      {
        name: 'input',
        type: 'string',
        description: 'Input image path',
        required: true,
      },
      {
        name: 'output',
        type: 'string',
        description: 'Output image path',
        required: true,
      },
      {
        name: 'format',
        type: 'string',
        description: 'Target format (png, jpeg, webp, gif, bmp)',
        required: true,
      },
    ],
    aliases: ['img_convert', 'image_convert'],
    searchTips: ['image', 'convert', 'format'],
    isEnabled: () => true,
    isReadOnly: () => false,
    isDestructive: () => false,
    isConcurrencySafe: () => true,
    /** U-03（2026-10-19）：模型可见出参结构（`ImageProcessor.ProcessResult`） */
    outputJsonSchema: IMAGE_PROCESS_OUTPUT_JSON_SCHEMA,

    async execute(
      input: Record<string, unknown>,
      _context: ToolUseContext
    ): Promise<MediaToolResult> {
      const startTime = Date.now();
      const inPath = input.input as string;
      const outPath = input.output as string;
      const format = input.format as string;

      // 输入是纯读路径（与 file_read / doc_inspect 同口径，不限受管媒体目录）：
      // 2026-12-19（session_mxtbndkb055f60ad73）页图在 `~/.pyapp/temp/...` 被旧闸拒绝。
      const safeInput = resolveReadablePath(inPath);
      if (!safeInput.valid) {
        return {
          status: ToolExecutionStatus.FAILURE,
          error: safeInput.error,
          executionTime: Date.now() - startTime,
          output: '',
          errorOutput: safeInput.error!,
          // §8.7（2026-12-01）：路径守卫拒绝属越界类失败（此前空归因）
          failureKind: 'workspace_escape',
          metadata: { errorCode: MediaErrorCode.PATH_INSECURE },
          executionId: `img_convert_${Date.now()}`,
          toolName: 'media_image_convert',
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
          // §8.7（2026-12-01）：输出路径越界同样归为 workspace_escape
          failureKind: 'workspace_escape',
          metadata: { errorCode: MediaErrorCode.PATH_INSECURE },
          executionId: `img_convert_${Date.now()}`,
          toolName: 'media_image_convert',
          timestamp: Date.now(),
        };
      }

      try {
        const result = await imageProcessor.convert(
          safeInput.path!,
          safeOutput.path!,
          format as ImageFormat
        );
        if (!result.success) {
          return {
            status: ToolExecutionStatus.FAILURE,
            error: result.error || 'Conversion failed',
            executionTime: Date.now() - startTime,
            output: '',
            errorOutput: result.error || '',
            // §8.7（2026-12-01）：图像转换失败归类为执行异常
            failureKind: 'tool_error',
            metadata: { errorCode: MediaErrorCode.PROCESS_FAILED },
            executionId: `img_convert_${Date.now()}`,
            toolName: 'media_image_convert',
            timestamp: Date.now(),
          };
        }

        logger.info('Image converted', {
          input: safeInput.path,
          output: safeOutput.path,
          format,
        });
        return {
          status: ToolExecutionStatus.SUCCESS,
          data: result,
          output: JSON.stringify(result),
          errorOutput: '',
          metadata: {
            inputPath: safeInput.path,
            outputPath: safeOutput.path,
            format,
          },
          executionTime: Date.now() - startTime,
          outputPath: safeOutput.path,
          outputSize: result.processedSize,
          executionId: `img_convert_${Date.now()}`,
          toolName: 'media_image_convert',
          timestamp: Date.now(),
          content: `图片已转换为 ${format}: ${safeOutput.path}`,
        };
      } catch (err) {
        await handleError(err, {
          module: 'media:tool:convert',
          action: 'execute',
          context: { input: safeInput.path, format },
        });
        return {
          status: ToolExecutionStatus.FAILURE,
          error: err instanceof Error ? err.message : String(err),
          executionTime: Date.now() - startTime,
          output: '',
          errorOutput: String(err),
          // §8.7（2026-12-01）：未预期异常归类为执行异常
          failureKind: 'tool_error',
          metadata: { errorCode: MediaErrorCode.PROCESS_FAILED },
          executionId: `img_convert_${Date.now()}`,
          toolName: 'media_image_convert',
          timestamp: Date.now(),
        };
      }
    },

    getInfo(): ToolInfo {
      return {
        name: 'media_image_convert',
        description: 'Convert image format',
        params: [
          {
            name: 'input',
            type: 'string',
            description: 'Input image path',
            required: true,
          },
          {
            name: 'output',
            type: 'string',
            description: 'Output image path',
            required: true,
          },
          {
            name: 'format',
            type: 'string',
            description: 'Target format',
            required: true,
          },
        ],
        aliases: ['img_convert', 'image_convert'],
        searchTips: ['image', 'convert'],
        enabled: true,
        readOnly: false,
        destructive: false,
        concurrencySafe: true,
        deferred: false,
        alwaysLoad: false,
        interruptBehavior: 'block',
        outputJsonSchema: IMAGE_PROCESS_OUTPUT_JSON_SCHEMA,
      };
    },
  };
}
