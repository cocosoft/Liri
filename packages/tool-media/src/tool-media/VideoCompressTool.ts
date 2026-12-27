// MIT License
// Copyright (c) 2026 190615273@qq.com

import type {
  Tool,
  ToolParam,
  ToolInfo,
} from '@openliri/infra/utils/toolContract/Tool';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { resolveReadablePath, resolveSafePath } from './MediaPathGuard';
import { MediaErrorCode, MEDIA_ERROR_MESSAGES } from './MediaErrorCodes';
import type { MediaToolResult } from './MediaToolResult';
import { MEDIA_FILE_OUTPUT_JSON_SCHEMA } from './mediaOutputSchemas';
import { videoProcessor } from '@openliri/infra/media/video/VideoProcessor';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import fs from 'fs';
import path from 'path';

const logger = getLogger('media:tool:compress');

export function createVideoCompressTool(): Tool {
  return {
    name: 'media_video_compress',
    description: 'Compress video with quality and resolution options',
    params: [
      {
        name: 'input',
        type: 'string',
        description: 'Input video path',
        required: true,
      },
      {
        name: 'output',
        type: 'string',
        description: 'Output video path',
        required: true,
      },
      {
        name: 'quality',
        type: 'number',
        description: 'Quality (0-100)',
        required: false,
      },
      {
        name: 'maxWidth',
        type: 'number',
        description: 'Max width in pixels',
        required: false,
      },
      {
        name: 'maxHeight',
        type: 'number',
        description: 'Max height in pixels',
        required: false,
      },
    ],
    aliases: ['video_compress'],
    searchTips: ['video', 'compress'],
    isEnabled: () => true,
    isReadOnly: () => false,
    isDestructive: () => false,
    isConcurrencySafe: () => false,
    /** U-03（2026-10-20）：模型可见出参结构（单文件产出族） */
    outputJsonSchema: MEDIA_FILE_OUTPUT_JSON_SCHEMA,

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
          executionId: `vid_compress_${Date.now()}`,
          toolName: 'media_video_compress',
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
          executionId: `vid_compress_${Date.now()}`,
          toolName: 'media_video_compress',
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
          executionId: `vid_compress_${Date.now()}`,
          toolName: 'media_video_compress',
          timestamp: Date.now(),
        };
      }

      try {
        const options: Record<string, unknown> = {};
        if (input.quality !== undefined)
          options.quality = input.quality as number;
        if (input.maxWidth !== undefined)
          options.maxWidth = input.maxWidth as number;
        if (input.maxHeight !== undefined)
          options.maxHeight = input.maxHeight as number;

        // Issue #1629：ffmpeg 不自动创建输出父目录，嵌套受管路径需先建目录
        const outputDir = path.dirname(safeOutput.path!);
        if (!fs.existsSync(outputDir)) {
          fs.mkdirSync(outputDir, { recursive: true });
        }

        const success = await videoProcessor.compress(
          safeInput.path!,
          safeOutput.path!,
          options as Record<string, unknown>
        );
        if (!success) {
          return {
            status: ToolExecutionStatus.FAILURE,
            error: MEDIA_ERROR_MESSAGES[MediaErrorCode.FFMPEG_UNAVAILABLE],
            executionTime: Date.now() - startTime,
            output: '',
            errorOutput:
              MEDIA_ERROR_MESSAGES[MediaErrorCode.FFMPEG_UNAVAILABLE],
            metadata: { errorCode: MediaErrorCode.FFMPEG_UNAVAILABLE },
            executionId: `vid_compress_${Date.now()}`,
            toolName: 'media_video_compress',
            timestamp: Date.now(),
          };
        }

        const outputSize = fs.existsSync(safeOutput.path!)
          ? fs.statSync(safeOutput.path!).size
          : 0;
        const originalSize = fs.statSync(safeInput.path!).size;
        logger.info('Video compressed', {
          input: safeInput.path,
          output: safeOutput.path,
        });
        return {
          status: ToolExecutionStatus.SUCCESS,
          // U-03（2026-10-20）：结构化出参（与 MEDIA_FILE_OUTPUT_JSON_SCHEMA 键集一致）
          data: {
            success: true,
            filePath: safeOutput.path!,
            originalSize,
            processedSize: outputSize,
          },
          output: JSON.stringify({ outputPath: safeOutput.path, outputSize }),
          errorOutput: '',
          metadata: { inputPath: safeInput.path, outputPath: safeOutput.path },
          executionTime: Date.now() - startTime,
          outputPath: safeOutput.path,
          outputSize,
          executionId: `vid_compress_${Date.now()}`,
          toolName: 'media_video_compress',
          timestamp: Date.now(),
          content: `视频已压缩: ${safeOutput.path}`,
        };
      } catch (err) {
        await handleError(err, {
          module: 'media:tool:compress',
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
          executionId: `vid_compress_${Date.now()}`,
          toolName: 'media_video_compress',
          timestamp: Date.now(),
        };
      }
    },

    getInfo(): ToolInfo {
      return {
        name: 'media_video_compress',
        description: 'Compress video with quality and resolution options',
        params: [
          {
            name: 'input',
            type: 'string',
            description: 'Input video path',
            required: true,
          },
          {
            name: 'output',
            type: 'string',
            description: 'Output video path',
            required: true,
          },
          {
            name: 'quality',
            type: 'number',
            description: 'Quality (0-100)',
            required: false,
          },
          {
            name: 'maxWidth',
            type: 'number',
            description: 'Max width in pixels',
            required: false,
          },
          {
            name: 'maxHeight',
            type: 'number',
            description: 'Max height in pixels',
            required: false,
          },
        ],
        aliases: ['video_compress'],
        searchTips: ['video', 'compress'],
        enabled: true,
        readOnly: false,
        destructive: false,
        concurrencySafe: false,
        deferred: false,
        alwaysLoad: false,
        interruptBehavior: 'block',
        outputJsonSchema: MEDIA_FILE_OUTPUT_JSON_SCHEMA,
      };
    },
  };
}
