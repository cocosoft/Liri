// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * MediaInfoTool — 查询媒体文件元数据
 *
 * 统一查询图片/视频/音频/PDF 的元信息（尺寸、时长、格式等）。
 */

import type {
  Tool,
  ToolParam,
  ToolInfo,
} from '@openliri/infra/utils/toolContract/Tool';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { MEDIA_INFO_OUTPUT_JSON_SCHEMA } from './mediaOutputSchemas';
import { ffmpegWrapper } from '@openliri/infra/media/ffmpeg/FFmpegWrapper';
import { resolveReadablePath } from './MediaPathGuard';
import { MediaErrorCode, MEDIA_ERROR_MESSAGES } from './MediaErrorCodes';
import type { MediaToolResult } from './MediaToolResult';
import { imageFormatDetector } from '@openliri/infra/media/image/ImageFormatDetector';
import { mediaStore } from '@openliri/infra/media/store/MediaStore';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';

const logger = getLogger('media:tool:info');

export function createMediaInfoTool(): Tool {
  return {
    name: 'media_info',
    description:
      'Get metadata of a media file (image/video/audio/pdf). Returns dimensions, format, duration, file size etc.',
    params: [
      {
        name: 'filePath',
        type: 'string',
        description: 'Path to the media file',
        required: true,
      },
    ],
    aliases: ['file_info'],
    searchTips: ['media', 'info', 'metadata', 'dimensions', 'size'],
    isEnabled: () => true,
    isReadOnly: () => true,
    isDestructive: () => false,
    isConcurrencySafe: () => true,
    /** U-03（2026-10-19）：模型可见出参结构（MediaFileInfo 投影） */
    outputJsonSchema: MEDIA_INFO_OUTPUT_JSON_SCHEMA,

    async execute(
      input: Record<string, unknown>,
      _context: ToolUseContext
    ): Promise<MediaToolResult> {
      const startTime = Date.now();
      const filePath = input.filePath as string;

      // 路径安全校验：纯读元数据（与 file_read / doc_inspect 同口径，不限受管媒体目录）。
      // 2026-12-19（session_mxtbndkb055f60ad73）：document_render / media_pdf_extract 渲染的页图
      // 落在 `~/.pyapp/temp/pdf-pages/...`，旧 `resolveSafePath` 以"不在允许目录"拒绝 ⇒ 模型只能
      // 换 bash/python 反复试探。
      const safe = resolveReadablePath(filePath);
      if (!safe.valid) {
        return {
          status: ToolExecutionStatus.FAILURE,
          error: safe.error,
          executionTime: Date.now() - startTime,
          output: '',
          errorOutput: safe.error!,
          metadata: { errorCode: MediaErrorCode.PATH_INSECURE },
          executionId: `media_info_${Date.now()}`,
          toolName: 'media_info',
          timestamp: Date.now(),
        };
      }

      try {
        const info = mediaStore.getInfo(safe.path!);
        if (!info) {
          return {
            status: ToolExecutionStatus.FAILURE,
            error: MEDIA_ERROR_MESSAGES[MediaErrorCode.FILE_NOT_FOUND],
            executionTime: Date.now() - startTime,
            output: '',
            errorOutput: '',
            metadata: { errorCode: MediaErrorCode.FILE_NOT_FOUND },
            executionId: `media_info_${Date.now()}`,
            toolName: 'media_info',
            timestamp: Date.now(),
          };
        }

        // 图像额外信息
        let dimensions: { width: number; height: number } | null = null;
        try {
          const dimResult = imageFormatDetector.detectDimensions(safe.path!);
          if (dimResult) {
            dimensions = { width: dimResult.width, height: dimResult.height };
          }
        } catch {
          // 非图像文件跳过尺寸检测
        }

        const metadata: Record<string, unknown> = {
          format: info.mimeType,
          fileSize: info.size,
          createdAt: info.createdAt,
        };
        if (dimensions) {
          metadata.dimensions = dimensions;
        }
        // #2310：音视频探测 duration，兑现 media_info 描述与输出声明
        if (
          info.mimeType.startsWith('video/') ||
          info.mimeType.startsWith('audio/')
        ) {
          try {
            const probing = await ffmpegWrapper.probe(safe.path!);
            const rawDuration = probing?.format?.duration;
            const duration =
              typeof rawDuration === 'number'
                ? rawDuration
                : Number(rawDuration);
            if (Number.isFinite(duration) && duration >= 0) {
              metadata.duration = duration;
            }
          } catch {
            // probe 不可用/失败时省略 duration，不影响基础元数据
          }
        }

        logger.info('Media info retrieved', {
          filePath: safe.path,
          ...metadata,
        });

        return {
          status: ToolExecutionStatus.SUCCESS,
          data: metadata,
          output: JSON.stringify(metadata),
          errorOutput: '',
          metadata,
          executionTime: Date.now() - startTime,
          outputSize: info.size,
          executionId: `media_info_${Date.now()}`,
          toolName: 'media_info',
          timestamp: Date.now(),
          content: `文件信息: ${JSON.stringify(metadata)}`,
        };
      } catch (err) {
        await handleError(err, {
          module: 'media:tool:info',
          action: 'execute',
          context: { filePath: safe.path },
        });
        return {
          status: ToolExecutionStatus.FAILURE,
          error: err instanceof Error ? err.message : String(err),
          executionTime: Date.now() - startTime,
          output: '',
          errorOutput: String(err),
          metadata: { errorCode: MediaErrorCode.PROCESS_FAILED },
          executionId: `media_info_${Date.now()}`,
          toolName: 'media_info',
          timestamp: Date.now(),
        };
      }
    },

    getInfo(): ToolInfo {
      return {
        name: 'media_info',
        description: 'Get metadata of a media file',
        params: [
          {
            name: 'filePath',
            type: 'string',
            description: 'Path to the media file',
            required: true,
          },
        ],
        aliases: ['file_info'],
        searchTips: ['media', 'info', 'metadata'],
        enabled: true,
        readOnly: true,
        destructive: false,
        concurrencySafe: true,
        deferred: false,
        alwaysLoad: false,
        interruptBehavior: 'block',
        outputJsonSchema: MEDIA_INFO_OUTPUT_JSON_SCHEMA,
      };
    },
  };
}
