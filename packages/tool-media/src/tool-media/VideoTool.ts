import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
/**
 * VideoTool
 * 通用视频编辑工具
 * 支持 trim / compress / extract-audio / convert / info 等编辑操作
 * 复用现有 media/video/VideoProcessor.ts 和 media/ffmpeg/FFmpegWrapper.ts
 */

import * as fs from 'fs';
import { resolveReadablePath, resolveSafePath } from './MediaPathGuard';
import * as path from 'path';

import { BaseTool } from '@openliri/tool-base';
import type {
  ToolResult,
  ToolUseContext,
  ToolParam,
} from '@openliri/infra/utils/toolContract';

// 2026-11-21（C5 媒体实现统一）：与 `media_video_*` 共用 infra 单例（不再自建实例）
import { videoProcessor } from '@openliri/infra/media/video/VideoProcessor';
import { ffmpegWrapper } from '@openliri/infra/media/ffmpeg/FFmpegWrapper';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('tools:VideoTool:VideoTool');

/**
 * 视频编辑操作参数
 */
export interface VideoEditInput {
  action: 'trim' | 'compress' | 'extract-audio' | 'convert' | 'info';
  inputPath: string;
  outputPath?: string;
  startTime?: number;
  duration?: number;
  format?: string;
  quality?: number;
  maxWidth?: number;
  maxHeight?: number;
}

/**
 * 视频编辑结果
 */
export interface VideoEditOutput {
  action: string;
  inputPath: string;
  outputPath?: string;
  originalSize?: number;
  processedSize?: number;
  duration?: number;
  width?: number;
  height?: number;
  format?: string;
  codec?: string;
}

/**
 * U-03（2026-10-19）：`video` 的**模型可见出参结构**（JSON Schema），
 * 与 `VideoEditOutput` 逐字段对齐。
 */
const VIDEO_EDIT_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    action: { type: 'string', description: '执行的操作' },
    inputPath: { type: 'string', description: '输入视频路径' },
    outputPath: { type: 'string', description: '输出视频路径（写文件操作）' },
    originalSize: { type: 'number', description: '原始文件大小（字节）' },
    processedSize: { type: 'number', description: '处理后文件大小（字节）' },
    duration: { type: 'number', description: '时长（秒）' },
    width: { type: 'number', description: '宽度（像素）' },
    height: { type: 'number', description: '高度（像素）' },
    format: { type: 'string', description: '容器/文件格式' },
    codec: { type: 'string', description: '视频编码' },
  },
  required: ['action', 'inputPath'],
};

/**
 * 生成同目录默认输出路径（Issue #1422）：基于 path.parse，
 * 避免无扩展名输入时 `replace('', suffix)` 把后缀插到路径开头。
 */
export function buildVideoOutputPath(
  inputPath: string,
  suffix: string,
  extOverride?: string
): string {
  const parsed = path.parse(inputPath);
  const ext = extOverride ?? parsed.ext;
  return path.join(parsed.dir, `${parsed.name}${suffix}${ext}`);
}

/** 仅在输出目录不存在时创建，避免相对路径 dirname='.' 时 mkdirSync('.') 报错 */
function ensureOutputDir(outputPath: string): void {
  const dir = path.dirname(outputPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/**
 * #2410：读写守卫拒绝的统一失败出口（`failureKind` 沿用 `TOOL_FAILURE_KINDS`
 * 中 PathGuard 归口 `safety_blocked`，与 `mediaApprovalPreview` 同口径）。
 */
function pathBlocked(error: string | undefined, inputPath: string): ToolResult {
  logger.warn('VideoTool · 路径被媒体路径守卫拒绝', { inputPath, error });
  return {
    success: false,
    failureKind: 'safety_blocked',
    error: error ?? `路径不在允许的目录范围内: ${inputPath}`,
  };
}

/**
 * 输出（写盘）守卫：显式 `outputPath` 与**默认输出**共用同一判定。
 * 默认输出由输入同目录拼出，而输入只受"只读语义"约束、可能落在受管目录之外，
 * 故必须在此对最终输出路径再判一次（并在任何 mkdir/ffmpeg 之前）。
 */
function guardOutputPath(outputPath: string): ToolResult | null {
  const check = resolveSafePath(outputPath);
  return check.valid ? null : pathBlocked(check.error, outputPath);
}

export class VideoTool extends BaseTool {
  name = TOOL_NAME_CONSTANTS.video;

  description =
    'Edit and manipulate videos. Supports trim, compress, extract audio, format conversion, and metadata info.';

  /** U-03（2026-10-19）：模型可见出参结构（编辑结果元数据） */
  override outputJsonSchema = VIDEO_EDIT_OUTPUT_JSON_SCHEMA;

  params: ToolParam[] = [
    {
      name: 'action',
      type: 'string',
      enum: ['trim', 'compress', 'extract-audio', 'convert', 'info'],
      description: 'Video editing action to perform',
      required: true,
    },
    {
      name: 'inputPath',
      type: 'string',
      description: 'Path to the input video file',
      required: true,
    },
    {
      name: 'outputPath',
      type: 'string',
      description: 'Path for the output video file',
      required: false,
    },
    {
      name: 'startTime',
      type: 'number',
      description: 'Start time in seconds for trim action',
      required: false,
    },
    {
      name: 'duration',
      type: 'number',
      description: 'Duration in seconds for trim action',
      required: false,
    },
    {
      name: 'format',
      type: 'string',
      description: 'Target format (e.g., mp4, webm, avi) for convert action',
      required: false,
    },
    {
      name: 'quality',
      type: 'number',
      description: 'Output quality (1-100) for compress action',
      required: false,
    },
    {
      name: 'maxWidth',
      type: 'number',
      description: 'Maximum width for compress/resize',
      required: false,
    },
    {
      name: 'maxHeight',
      type: 'number',
      description: 'Maximum height for compress/resize',
      required: false,
    },
  ];

  async execute(input: any, _context: ToolUseContext): Promise<ToolResult> {
    try {
      const params = input as VideoEditInput;

      if (!params.inputPath) {
        return {
          failureKind: 'tool_error',
          success: false,
          error: 'inputPath is required',
        };
      }

      // #2410：遗留工具统一接入 MediaPathGuard 读写守卫
      // 读：只读语义（拦穿越/系统目录，不要求落在受管目录内）
      const readCheck = resolveReadablePath(params.inputPath);
      if (!readCheck.valid) {
        return pathBlocked(readCheck.error, params.inputPath);
      }
      // 写：显式 outputPath 必须在受管目录白名单内（ffmpeg 之前判定）
      if (params.outputPath) {
        const writeBlocked = guardOutputPath(params.outputPath);
        if (writeBlocked) return writeBlocked;
      }
      if (!fs.existsSync(params.inputPath)) {
        return {
          failureKind: 'not_found',
          success: false,
          error: `Input file not found: ${params.inputPath}`,
        };
      }

      switch (params.action) {
        case 'trim':
          return this.handleTrim(params);
        case 'compress':
          return this.handleCompress(params);
        case 'extract-audio':
          return this.handleExtractAudio(params);
        case 'convert':
          return this.handleConvert(params);
        case 'info':
          return this.handleInfo(params);
        default:
          return {
            failureKind: 'tool_error',
            success: false,
            error: `Unknown action: ${params.action}. Supported: trim, compress, extract-audio, convert, info`,
          };
      }
    } catch (error) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: `Video operation failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /**
   * 裁剪视频片段
   */
  private async handleTrim(params: VideoEditInput): Promise<ToolResult> {
    if (params.startTime === undefined && params.duration === undefined) {
      return {
        failureKind: 'tool_error',
        success: false,
        error:
          'At least one of startTime or duration is required for trim action',
      };
    }
    // Issue #1650：时间参数必须为有限数值，NaN/负数不得传给 ffmpeg
    if (
      params.startTime !== undefined &&
      (typeof params.startTime !== 'number' ||
        !Number.isFinite(params.startTime) ||
        params.startTime < 0)
    ) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: 'startTime must be a non-negative finite number',
      };
    }
    if (
      params.duration !== undefined &&
      (typeof params.duration !== 'number' ||
        !Number.isFinite(params.duration) ||
        params.duration <= 0)
    ) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: 'duration must be a positive finite number',
      };
    }

    const outputPath =
      params.outputPath || buildVideoOutputPath(params.inputPath, '_trimmed');
    const outputBlocked = guardOutputPath(outputPath);
    if (outputBlocked) return outputBlocked;
    ensureOutputDir(outputPath);

    // 2026-11-21（C5）：裁剪实现已收口到 `VideoProcessor.trim`（参数构造不再散落在工具层）
    const result = await videoProcessor.trim(params.inputPath, outputPath, {
      startTime: params.startTime,
      duration: params.duration,
    });

    if (!result.success) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: `Trim failed: ${result.stderr.substring(0, 500)}`,
      };
    }

    const outStat = fs.statSync(outputPath);
    const inStat = fs.statSync(params.inputPath);

    const data: VideoEditOutput = {
      action: 'trim',
      inputPath: params.inputPath,
      outputPath,
      originalSize: inStat.size,
      processedSize: outStat.size,
      duration: params.duration,
    };

    return {
      success: true,
      data,
      output: `Video trimmed: ${outputPath} (${(outStat.size / 1024 / 1024).toFixed(1)} MB)`,
    };
  }

  /**
   * 压缩视频
   */
  private async handleCompress(params: VideoEditInput): Promise<ToolResult> {
    const outputPath =
      params.outputPath ||
      buildVideoOutputPath(params.inputPath, '_compressed');
    const outputBlocked = guardOutputPath(outputPath);
    if (outputBlocked) return outputBlocked;
    ensureOutputDir(outputPath);

    const success = await videoProcessor.compress(
      params.inputPath,
      outputPath,
      {
        maxWidth: params.maxWidth,
        maxHeight: params.maxHeight,
        quality: params.quality,
      }
    );

    if (!success) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: 'Compression failed',
      };
    }

    const outStat = fs.statSync(outputPath);
    const inStat = fs.statSync(params.inputPath);

    const data: VideoEditOutput = {
      action: 'compress',
      inputPath: params.inputPath,
      outputPath,
      originalSize: inStat.size,
      processedSize: outStat.size,
    };

    return {
      success: true,
      data,
      output: `Video compressed: ${outputPath} (${(outStat.size / 1024 / 1024).toFixed(1)} MB, was ${(inStat.size / 1024 / 1024).toFixed(1)} MB)`,
    };
  }

  /**
   * 提取音频
   */
  private async handleExtractAudio(
    params: VideoEditInput
  ): Promise<ToolResult> {
    // Issue #1413：VideoProcessor.extractAudio 固定输出 PCM WAV，默认扩展名应为 .wav
    const outputPath =
      params.outputPath || buildVideoOutputPath(params.inputPath, '', '.wav');
    const outputBlocked = guardOutputPath(outputPath);
    if (outputBlocked) return outputBlocked;
    ensureOutputDir(outputPath);

    const success = await videoProcessor.extractAudio(
      params.inputPath,
      outputPath
    );

    if (!success) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: 'Audio extraction failed',
      };
    }

    const outStat = fs.statSync(outputPath);
    const inStat = fs.statSync(params.inputPath);

    const data: VideoEditOutput = {
      action: 'extract-audio',
      inputPath: params.inputPath,
      outputPath,
      originalSize: inStat.size,
      processedSize: outStat.size,
    };

    return {
      success: true,
      data,
      output: `Audio extracted: ${outputPath} (${(outStat.size / 1024 / 1024).toFixed(1)} MB)`,
    };
  }

  /**
   * 转换视频格式
   */
  private async handleConvert(params: VideoEditInput): Promise<ToolResult> {
    if (!params.format) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: 'Target format is required for convert action',
      };
    }

    const ext = `.${params.format}`;
    let outputPath = params.outputPath;
    if (!outputPath) {
      // Issue #1616：同格式默认输出加 _converted，避免 outputPath === inputPath 原地覆盖
      const parsed = path.parse(params.inputPath);
      const normalizeExt = (value: string): string => {
        const lower = value.toLowerCase();
        return lower === '.jpg' ? '.jpeg' : lower;
      };
      const sameFormat = normalizeExt(parsed.ext) === normalizeExt(ext);
      outputPath = buildVideoOutputPath(
        params.inputPath,
        sameFormat ? '_converted' : '',
        ext
      );
    }
    const outputBlocked = guardOutputPath(outputPath);
    if (outputBlocked) return outputBlocked;
    ensureOutputDir(outputPath);

    const probing = await ffmpegWrapper.probe(params.inputPath);
    if (!probing) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: 'Failed to probe input video',
      };
    }

    // 2026-11-21（C5）：转换实现已收口到 `VideoProcessor.convert`
    const result = await videoProcessor.convert(params.inputPath, outputPath);

    if (!result.success) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: `Convert failed: ${result.stderr.substring(0, 500)}`,
      };
    }

    const outStat = fs.statSync(outputPath);
    const inStat = fs.statSync(params.inputPath);

    const data: VideoEditOutput = {
      action: 'convert',
      inputPath: params.inputPath,
      outputPath,
      originalSize: inStat.size,
      processedSize: outStat.size,
      format: params.format,
    };

    return {
      success: true,
      data,
      output: `Video converted to ${params.format}: ${outputPath}`,
    };
  }

  /**
   * 获取视频信息
   */
  private async handleInfo(params: VideoEditInput): Promise<ToolResult> {
    const info = await videoProcessor.getInfo(params.inputPath);

    if (!info) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: 'Failed to get video info',
      };
    }

    const data: VideoEditOutput = {
      action: 'info',
      inputPath: params.inputPath,
      originalSize: info.fileSize,
      duration: info.duration,
      width: info.width,
      height: info.height,
      format: info.format,
      codec: info.codec,
    };

    const lines = [
      `File: ${params.inputPath}`,
      `Size: ${(info.fileSize / 1024 / 1024).toFixed(1)} MB`,
      `Duration: ${info.duration}s`,
      `Resolution: ${info.width}x${info.height}`,
      `Format: ${info.format}`,
      `Codec: ${info.codec}`,
    ];

    return {
      success: true,
      data,
      output: lines.join('\n'),
    };
  }
}

/**
 * 创建 VideoTool 实例
 */
export function createVideoTool(): VideoTool {
  return new VideoTool();
}
