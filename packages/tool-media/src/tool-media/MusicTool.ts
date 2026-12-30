import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
/**
 * MusicTool
 * 通用音频/音乐编辑工具
 * 支持 convert / info / trim / volume 等编辑操作
 * 复用现有 media/ffmpeg/FFmpegWrapper.ts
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

// 2026-11-21（C5 媒体实现统一）：与 media 面共用 infra 单例（不再自建实例）
import { ffmpegWrapper } from '@openliri/infra/media/ffmpeg/FFmpegWrapper';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('tools:MusicTool:MusicTool');

/**
 * 音频编辑操作参数
 */
export interface MusicEditInput {
  action: 'convert' | 'info' | 'trim' | 'volume';
  inputPath: string;
  outputPath?: string;
  format?: string;
  startTime?: number;
  duration?: number;
  volume?: number;
  bitrate?: string;
}

/**
 * 音频编辑结果
 */
export interface MusicEditOutput {
  action: string;
  inputPath: string;
  outputPath?: string;
  originalSize?: number;
  processedSize?: number;
  duration?: number;
  format?: string;
  codec?: string;
  bitrate?: string;
}

/**
 * U-03（2026-10-19）：`music` 的**模型可见出参结构**（JSON Schema），
 * 与 `MusicEditOutput` 逐字段对齐。
 */
const MUSIC_EDIT_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    action: { type: 'string', description: '执行的操作' },
    inputPath: { type: 'string', description: '输入音频路径' },
    outputPath: { type: 'string', description: '输出音频路径（写文件操作）' },
    originalSize: { type: 'number', description: '原始文件大小（字节）' },
    processedSize: { type: 'number', description: '处理后文件大小（字节）' },
    duration: { type: 'number', description: '时长（秒）' },
    format: { type: 'string', description: '音频格式' },
    codec: { type: 'string', description: '音频编码' },
    bitrate: { type: 'string', description: '码率（如 128k）' },
  },
  required: ['action', 'inputPath'],
};

/**
 * 生成同目录默认输出路径（Issue #1484）：基于 path.parse，
 * 避免无扩展名输入时 `replace('', suffix)` 把后缀插到路径开头。
 */
export function buildMusicOutputPath(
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
  logger.warn('MusicTool · 路径被媒体路径守卫拒绝', { inputPath, error });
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

export class MusicTool extends BaseTool {
  name = TOOL_NAME_CONSTANTS.music;

  description =
    'Edit and manipulate audio/music files. Supports format conversion, metadata info, trimming, and volume adjustment.';

  /** U-03（2026-10-19）：模型可见出参结构（编辑结果元数据） */
  override outputJsonSchema = MUSIC_EDIT_OUTPUT_JSON_SCHEMA;

  params: ToolParam[] = [
    {
      name: 'action',
      type: 'string',
      enum: ['convert', 'info', 'trim', 'volume'],
      description: 'Audio editing action to perform',
      required: true,
    },
    {
      name: 'inputPath',
      type: 'string',
      description: 'Path to the input audio file',
      required: true,
    },
    {
      name: 'outputPath',
      type: 'string',
      description: 'Path for the output audio file',
      required: false,
    },
    {
      name: 'format',
      type: 'string',
      description:
        'Target format (e.g., mp3, wav, flac, ogg, aac) for convert action',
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
      name: 'volume',
      type: 'number',
      description:
        'Volume multiplier (e.g., 0.5 halves volume, 2.0 doubles) for volume action',
      required: false,
    },
    {
      name: 'bitrate',
      type: 'string',
      description: 'Target bitrate (e.g., 128k, 192k, 320k) for convert action',
      required: false,
    },
  ];

  async execute(input: any, _context: ToolUseContext): Promise<ToolResult> {
    try {
      const params = input as MusicEditInput;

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
        case 'convert':
          return this.handleConvert(params);
        case 'info':
          return this.handleInfo(params);
        case 'trim':
          return this.handleTrim(params);
        case 'volume':
          return this.handleVolume(params);
        default:
          return {
            failureKind: 'tool_error',
            success: false,
            error: `Unknown action: ${params.action}. Supported: convert, info, trim, volume`,
          };
      }
    } catch (error) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: `Audio operation failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /**
   * 转换音频格式
   */
  private async handleConvert(params: MusicEditInput): Promise<ToolResult> {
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
      // Issue #1484：按 path.parse 生成同目录默认路径；同格式转换加 _converted 避免覆盖原文件
      const parsed = path.parse(params.inputPath);
      const normalizeExt = (value: string): string => {
        const lower = value.toLowerCase();
        return lower === '.jpg' ? '.jpeg' : lower;
      };
      const sameFormat = normalizeExt(parsed.ext) === normalizeExt(ext);
      outputPath = path.join(
        parsed.dir,
        `${parsed.name}${sameFormat ? '_converted' : ''}${ext}`
      );
    }
    const outputBlocked = guardOutputPath(outputPath);
    if (outputBlocked) return outputBlocked;
    ensureOutputDir(outputPath);

    const ffmpegArgs: string[] = [];
    if (params.bitrate) {
      ffmpegArgs.push('-b:a', params.bitrate);
    }

    const result = await ffmpegWrapper.run({
      input: params.inputPath,
      output: outputPath,
      args: ffmpegArgs,
      timeout: 180000,
    });

    if (!result.success) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: `Convert failed: ${result.stderr.substring(0, 500)}`,
      };
    }

    const outStat = fs.statSync(outputPath);
    const inStat = fs.statSync(params.inputPath);

    const data: MusicEditOutput = {
      action: 'convert',
      inputPath: params.inputPath,
      outputPath,
      originalSize: inStat.size,
      processedSize: outStat.size,
      format: params.format,
      bitrate: params.bitrate,
    };

    return {
      success: true,
      data,
      output: `Audio converted to ${params.format}: ${outputPath}`,
    };
  }

  /**
   * 获取音频信息
   */
  private async handleInfo(params: MusicEditInput): Promise<ToolResult> {
    const probing = await ffmpegWrapper.probe(params.inputPath);

    if (!probing) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: 'Failed to probe audio file',
      };
    }

    const audioStream = probing.streams.find((s) => s.codec_type === 'audio');
    // Issue #1475：ffprobe JSON 的 duration/size/bit_rate 实际为字符串，需归一化为有限数值
    const toNonNegativeNumber = (value: unknown): number => {
      const numeric = typeof value === 'number' ? value : Number(value);
      return Number.isFinite(numeric) && numeric >= 0 ? numeric : 0;
    };
    const size = toNonNegativeNumber(probing.format.size);
    const duration = toNonNegativeNumber(probing.format.duration);
    const rawBitRate =
      typeof probing.format.bit_rate === 'number'
        ? probing.format.bit_rate
        : Number(probing.format.bit_rate);
    const bitrate =
      Number.isFinite(rawBitRate) && rawBitRate > 0
        ? `${(rawBitRate / 1000).toFixed(0)}kbps`
        : undefined;

    const data: MusicEditOutput = {
      action: 'info',
      inputPath: params.inputPath,
      originalSize: size,
      duration,
      format: path.extname(params.inputPath).slice(1) || 'unknown',
      codec: audioStream?.codec_name,
      ...(bitrate !== undefined ? { bitrate } : {}),
    };

    const lines = [
      `File: ${params.inputPath}`,
      `Size: ${(size / 1024 / 1024).toFixed(1)} MB`,
      `Duration: ${duration.toFixed(1)}s`,
      `Codec: ${audioStream?.codec_name || 'unknown'}`,
      `Bitrate: ${bitrate ?? 'unknown'}`,
    ];

    return {
      success: true,
      data,
      output: lines.join('\n'),
    };
  }

  /**
   * 裁剪音频片段
   */
  private async handleTrim(params: MusicEditInput): Promise<ToolResult> {
    if (params.startTime === undefined && params.duration === undefined) {
      return {
        failureKind: 'tool_error',
        success: false,
        error:
          'At least one of startTime or duration is required for trim action',
      };
    }
    // issue #2296：时间参数必须为有限非负数，非法值不传给 ffmpeg
    if (
      params.startTime !== undefined &&
      (typeof params.startTime !== 'number' ||
        !Number.isFinite(params.startTime) ||
        params.startTime < 0)
    ) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: 'startTime must be a finite number >= 0',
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
        error: 'duration must be a finite number > 0',
      };
    }

    const outputPath =
      params.outputPath || buildMusicOutputPath(params.inputPath, '_trimmed');
    const outputBlocked = guardOutputPath(outputPath);
    if (outputBlocked) return outputBlocked;
    ensureOutputDir(outputPath);

    const ffmpegArgs: string[] = [];
    if (params.startTime !== undefined) {
      ffmpegArgs.push('-ss', String(params.startTime));
    }
    if (params.duration !== undefined) {
      ffmpegArgs.push('-t', String(params.duration));
    }
    ffmpegArgs.push('-c', 'copy');

    const result = await ffmpegWrapper.run({
      input: params.inputPath,
      output: outputPath,
      args: ffmpegArgs,
      timeout: 120000,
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

    const data: MusicEditOutput = {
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
      output: `Audio trimmed: ${outputPath} (${(outStat.size / 1024 / 1024).toFixed(1)} MB)`,
    };
  }

  /**
   * 调整音量
   */
  private async handleVolume(params: MusicEditInput): Promise<ToolResult> {
    if (
      params.volume === undefined ||
      typeof params.volume !== 'number' ||
      !Number.isFinite(params.volume) ||
      params.volume < 0
    ) {
      return {
        failureKind: 'tool_error',
        success: false,
        error:
          'Volume multiplier is required and must be a finite number >= 0 for volume action',
      };
    }

    const outputPath =
      params.outputPath || buildMusicOutputPath(params.inputPath, '_volume');
    const outputBlocked = guardOutputPath(outputPath);
    if (outputBlocked) return outputBlocked;
    ensureOutputDir(outputPath);

    const ffmpegArgs = ['-af', `volume=${params.volume}`];
    const result = await ffmpegWrapper.run({
      input: params.inputPath,
      output: outputPath,
      args: ffmpegArgs,
      timeout: 180000,
    });

    if (!result.success) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: `Volume adjustment failed: ${result.stderr.substring(0, 500)}`,
      };
    }

    const outStat = fs.statSync(outputPath);
    const inStat = fs.statSync(params.inputPath);

    const pct = Math.round(params.volume * 100);

    const data: MusicEditOutput = {
      action: 'volume',
      inputPath: params.inputPath,
      outputPath,
      originalSize: inStat.size,
      processedSize: outStat.size,
    };

    return {
      success: true,
      data,
      output: `Volume adjusted to ${pct}%: ${outputPath}`,
    };
  }
}

/**
 * 创建 MusicTool 实例
 */
export function createMusicTool(): MusicTool {
  return new MusicTool();
}
