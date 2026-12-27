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
import type { WatermarkOptions } from '@openliri/infra/media/image/ImageProcessor';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';

const logger = getLogger('media:tool:watermark');

export function createImageWatermarkTool(): Tool {
  return {
    name: 'media_image_watermark',
    description: 'Add a text watermark to an image',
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
        name: 'text',
        type: 'string',
        description: 'Watermark text',
        required: true,
      },
      {
        name: 'position',
        type: 'string',
        description:
          'Watermark position (top-left, top-right, bottom-left, bottom-right, center)',
        required: false,
      },
      {
        name: 'fontSize',
        type: 'number',
        description: 'Font size in pixels',
        required: false,
      },
      {
        name: 'color',
        type: 'string',
        description: 'Font color (e.g. rgba(255,255,255,0.5))',
        required: false,
      },
      {
        name: 'opacity',
        type: 'number',
        description: 'Text opacity 0-1',
        required: false,
      },
    ],
    aliases: ['img_watermark', 'image_watermark'],
    searchTips: ['image', 'watermark', 'text', 'overlay'],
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

      const safeInput = resolveReadablePath(inPath);
      if (!safeInput.valid) {
        return {
          status: ToolExecutionStatus.FAILURE,
          error: safeInput.error,
          executionTime: Date.now() - startTime,
          output: '',
          errorOutput: safeInput.error!,
          metadata: { errorCode: MediaErrorCode.PATH_INSECURE },
          executionId: `img_watermark_${Date.now()}`,
          toolName: 'media_image_watermark',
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
          executionId: `img_watermark_${Date.now()}`,
          toolName: 'media_image_watermark',
          timestamp: Date.now(),
        };
      }

      try {
        const options: Record<string, unknown> = {
          text: input.text as string,
        };
        if (input.position !== undefined) options.position = input.position;
        if (input.fontSize !== undefined) options.fontSize = input.fontSize;
        if (input.color !== undefined) options.color = input.color;
        if (input.opacity !== undefined) options.opacity = input.opacity;

        const result = await imageProcessor.watermark(
          safeInput.path!,
          safeOutput.path!,
          options as unknown as WatermarkOptions
        );
        if (!result.success) {
          return {
            status: ToolExecutionStatus.FAILURE,
            error: result.error || 'Watermark failed',
            executionTime: Date.now() - startTime,
            output: '',
            errorOutput: result.error || '',
            metadata: { errorCode: MediaErrorCode.PROCESS_FAILED },
            executionId: `img_watermark_${Date.now()}`,
            toolName: 'media_image_watermark',
            timestamp: Date.now(),
          };
        }

        logger.info('Image watermarked', {
          input: safeInput.path,
          output: safeOutput.path,
          options,
        });
        return {
          status: ToolExecutionStatus.SUCCESS,
          data: result,
          output: JSON.stringify(result),
          errorOutput: '',
          metadata: {
            inputPath: safeInput.path,
            outputPath: safeOutput.path,
            ...options,
          },
          executionTime: Date.now() - startTime,
          outputPath: safeOutput.path,
          outputSize: result.processedSize,
          executionId: `img_watermark_${Date.now()}`,
          toolName: 'media_image_watermark',
          timestamp: Date.now(),
          content: `图片已添加水印: ${safeOutput.path}`,
        };
      } catch (err) {
        await handleError(err, {
          module: 'media:tool:watermark',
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
          executionId: `img_watermark_${Date.now()}`,
          toolName: 'media_image_watermark',
          timestamp: Date.now(),
        };
      }
    },

    getInfo(): ToolInfo {
      return {
        name: 'media_image_watermark',
        description: 'Add a text watermark to an image',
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
            name: 'text',
            type: 'string',
            description: 'Watermark text',
            required: true,
          },
          {
            name: 'position',
            type: 'string',
            description: 'Watermark position',
            required: false,
          },
          {
            name: 'fontSize',
            type: 'number',
            description: 'Font size in pixels',
            required: false,
          },
          {
            name: 'color',
            type: 'string',
            description: 'Font color',
            required: false,
          },
          {
            name: 'opacity',
            type: 'number',
            description: 'Text opacity 0-1',
            required: false,
          },
        ],
        aliases: ['img_watermark', 'image_watermark'],
        searchTips: ['image', 'watermark'],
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
