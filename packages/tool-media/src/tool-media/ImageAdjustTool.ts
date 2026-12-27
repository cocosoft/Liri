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
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';

const logger = getLogger('media:tool:adjust');

export function createImageAdjustTool(): Tool {
  return {
    name: 'media_image_adjust',
    description: 'Adjust image brightness, contrast, saturation, and gamma',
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
        name: 'brightness',
        type: 'number',
        description: 'Brightness multiplier (1.0 = unchanged)',
        required: false,
      },
      {
        name: 'contrast',
        type: 'number',
        description: 'Contrast multiplier (1.0 = unchanged)',
        required: false,
      },
      {
        name: 'saturation',
        type: 'number',
        description: 'Saturation multiplier (1.0 = unchanged)',
        required: false,
      },
      {
        name: 'gamma',
        type: 'number',
        description: 'Gamma correction value (e.g. 2.2)',
        required: false,
      },
    ],
    aliases: ['img_adjust', 'image_adjust'],
    searchTips: ['image', 'adjust', 'brightness', 'contrast', 'saturation'],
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
          executionId: `img_adjust_${Date.now()}`,
          toolName: 'media_image_adjust',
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
          executionId: `img_adjust_${Date.now()}`,
          toolName: 'media_image_adjust',
          timestamp: Date.now(),
        };
      }

      try {
        const options: Record<string, unknown> = {};
        if (input.brightness !== undefined)
          options.brightness = input.brightness;
        if (input.contrast !== undefined) options.contrast = input.contrast;
        if (input.saturation !== undefined)
          options.saturation = input.saturation;
        if (input.gamma !== undefined) options.gamma = input.gamma;

        const result = await imageProcessor.adjust(
          safeInput.path!,
          safeOutput.path!,
          options as Record<string, unknown>
        );
        if (!result.success) {
          return {
            status: ToolExecutionStatus.FAILURE,
            error: result.error || 'Adjustment failed',
            executionTime: Date.now() - startTime,
            output: '',
            errorOutput: result.error || '',
            metadata: { errorCode: MediaErrorCode.PROCESS_FAILED },
            executionId: `img_adjust_${Date.now()}`,
            toolName: 'media_image_adjust',
            timestamp: Date.now(),
          };
        }

        logger.info('Image adjusted', {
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
          executionId: `img_adjust_${Date.now()}`,
          toolName: 'media_image_adjust',
          timestamp: Date.now(),
          content: `图片已调整: ${safeOutput.path}`,
        };
      } catch (err) {
        await handleError(err, {
          module: 'media:tool:adjust',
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
          executionId: `img_adjust_${Date.now()}`,
          toolName: 'media_image_adjust',
          timestamp: Date.now(),
        };
      }
    },

    getInfo(): ToolInfo {
      return {
        name: 'media_image_adjust',
        description: 'Adjust image brightness, contrast, saturation, and gamma',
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
            name: 'brightness',
            type: 'number',
            description: 'Brightness multiplier',
            required: false,
          },
          {
            name: 'contrast',
            type: 'number',
            description: 'Contrast multiplier',
            required: false,
          },
          {
            name: 'saturation',
            type: 'number',
            description: 'Saturation multiplier',
            required: false,
          },
          {
            name: 'gamma',
            type: 'number',
            description: 'Gamma correction value',
            required: false,
          },
        ],
        aliases: ['img_adjust', 'image_adjust'],
        searchTips: ['image', 'adjust'],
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
