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

const logger = getLogger('media:tool:extract-thumbnail');

export function createVideoExtractThumbnailTool(): Tool {
  return {
    name: 'media_video_extract_thumbnail',
    description: 'Extract a thumbnail image from video at specified time',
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
        description: 'Output image path',
        required: true,
      },
      {
        name: 'time',
        type: 'number',
        description: 'Time in seconds to capture thumbnail',
        required: false,
      },
    ],
    aliases: ['video_thumbnail', 'video_extract_thumbnail'],
    searchTips: ['video', 'thumbnail', 'snapshot'],
    isEnabled: () => true,
    isReadOnly: () => false,
    isDestructive: () => false,
    isConcurrencySafe: () => true,
    /** U-03（2026-10-20）：模型可见出参结构（单文件产出族；含 captureTime） */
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
          executionId: `vid_thumb_${Date.now()}`,
          toolName: 'media_video_extract_thumbnail',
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
          executionId: `vid_thumb_${Date.now()}`,
          toolName: 'media_video_extract_thumbnail',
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
          executionId: `vid_thumb_${Date.now()}`,
          toolName: 'media_video_extract_thumbnail',
          timestamp: Date.now(),
        };
      }

      // Issue #1650：time 未传默认 1；传入必须为有限非负数，非法值不建目录/不调用
      const rawTime: unknown = input.time ?? 1;
      if (
        typeof rawTime !== 'number' ||
        !Number.isFinite(rawTime) ||
        rawTime < 0
      ) {
        const message = 'time must be a non-negative finite number';
        return {
          status: ToolExecutionStatus.FAILURE,
          failureKind: 'tool_error',
          error: message,
          executionTime: Date.now() - startTime,
          output: '',
          errorOutput: message,
          metadata: { errorCode: MediaErrorCode.PROCESS_FAILED },
          executionId: `vid_thumb_${Date.now()}`,
          toolName: 'media_video_extract_thumbnail',
          timestamp: Date.now(),
        };
      }
      const captureTime = rawTime;

      try {
        // Issue #1629：ffmpeg 不自动创建输出父目录，嵌套受管路径需先建目录
        const outputDir = path.dirname(safeOutput.path!);
        if (!fs.existsSync(outputDir)) {
          fs.mkdirSync(outputDir, { recursive: true });
        }

        const success = await videoProcessor.extractThumbnail(
          safeInput.path!,
          safeOutput.path!,
          captureTime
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
            executionId: `vid_thumb_${Date.now()}`,
            toolName: 'media_video_extract_thumbnail',
            timestamp: Date.now(),
          };
        }

        const outputSize = fs.existsSync(safeOutput.path!)
          ? fs.statSync(safeOutput.path!).size
          : 0;
        const originalSize = fs.statSync(safeInput.path!).size;
        logger.info('Thumbnail extracted', {
          input: safeInput.path,
          output: safeOutput.path,
          time: captureTime,
        });
        return {
          status: ToolExecutionStatus.SUCCESS,
          // U-03（2026-10-20）：结构化出参（与 MEDIA_FILE_OUTPUT_JSON_SCHEMA 键集一致，额外 captureTime）
          data: {
            success: true,
            filePath: safeOutput.path!,
            originalSize,
            processedSize: outputSize,
            captureTime,
          },
          output: JSON.stringify({ outputPath: safeOutput.path, outputSize }),
          errorOutput: '',
          metadata: {
            inputPath: safeInput.path,
            outputPath: safeOutput.path,
            time: captureTime,
          },
          executionTime: Date.now() - startTime,
          outputPath: safeOutput.path,
          outputSize,
          executionId: `vid_thumb_${Date.now()}`,
          toolName: 'media_video_extract_thumbnail',
          timestamp: Date.now(),
          content: `缩略图已提取: ${safeOutput.path} (${captureTime}s)`,
        };
      } catch (err) {
        await handleError(err, {
          module: 'media:tool:extract-thumbnail',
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
          executionId: `vid_thumb_${Date.now()}`,
          toolName: 'media_video_extract_thumbnail',
          timestamp: Date.now(),
        };
      }
    },

    getInfo(): ToolInfo {
      return {
        name: 'media_video_extract_thumbnail',
        description: 'Extract a thumbnail image from video at specified time',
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
            description: 'Output image path',
            required: true,
          },
          {
            name: 'time',
            type: 'number',
            description: 'Time in seconds to capture thumbnail',
            required: false,
          },
        ],
        aliases: ['video_thumbnail', 'video_extract_thumbnail'],
        searchTips: ['video', 'thumbnail', 'snapshot'],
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
