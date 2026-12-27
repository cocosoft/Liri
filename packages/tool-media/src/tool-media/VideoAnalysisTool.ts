import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * VideoAnalysisTool — 视频内容分析工具
 *
 * 2026-12-25：原实现是"伪分析"—— 提取帧后只输出文件大小（`l3Result = l1Info`），
 * 从不调用视觉模型，`mode` / `prompt` 被忽略，所有帧时间戳恒为 0。现改为：
 * 1. `VideoProcessor.extractFrames` 提取关键帧（scene 检测 + 均匀回退 + 真实时间戳）；
 * 2. 逐帧经 `ImageAnalysisTool.analyzeWithCloudVision` 走既有 L3 视觉链路（含规范化/路由）；
 * 3. `auto|summary` 输出汇总报告，`frames` 输出逐帧结果；部分/全部失败如实归因。
 *
 * 参照 hermes hermes/tools/vision_tools.py video_analyze
 */

import { BaseTool } from '@openliri/tool-base';
import type {
  ToolUseContext,
  ToolResult,
  ToolParam,
} from '@openliri/infra/utils/toolContract';
import { getLogger } from '@openliri/infra/monitoring';
import { resolveTempDir } from '@openliri/infra/environment';
import * as path from 'path';
import * as fs from 'fs';
import { randomUUID } from 'crypto';
import { resolveReadablePath } from './MediaPathGuard';
import {
  videoProcessor,
  clampVideoFrameCount,
  type ExtractFramesOptions,
  type FrameExtractionResult,
  type VideoInfo,
} from '@openliri/infra/media/video/VideoProcessor';
import { analyzeImageFileWithCloudVision } from '@openliri/infra/media/vision/cloudVisionService';

const logger = getLogger('tools:video-analysis');

/** 支持的视频格式 */
const SUPPORTED_VIDEO_FORMATS = ['mp4', 'webm', 'mov', 'avi', 'mkv', 'mpeg'];

/** 最大视频文件大小：50MB */
const MAX_VIDEO_SIZE = 50 * 1024 * 1024;

/** 逐帧视觉分析并发上限（有界并发：压缩长视频耗时，同时避免触发供应商限流） */
const FRAME_ANALYSIS_CONCURRENCY = 2;

/** 默认视觉分析提示词（调用方未传 prompt 时使用） */
const DEFAULT_FRAME_VISION_PROMPT =
  '请详细描述这一视频帧中的画面内容（主体、动作、场景、文字/界面元素等）。';

type VideoAnalysisMode = 'summary' | 'frames' | 'auto';

interface VideoAnalysisInput {
  videoPath: string;
  /** 分析模式: summary(汇总) | frames(逐帧) | auto(自动) */
  mode?: VideoAnalysisMode;
  /** 最多提取的帧数（默认 10，夹取到 1-20） */
  maxFrames?: number;
  /** AI 视觉分析的 prompt */
  prompt?: string;
}

export interface FrameAnalysisResult {
  success: boolean;
  description: string;
  error?: string;
  durationMs?: number;
}

/**
 * 可注入依赖（默认走 infra/既有实现；单测注入替身以避免依赖本机 ffmpeg/视觉模型）。
 */
export interface VideoAnalysisDeps {
  getVideoInfo?: (videoPath: string) => Promise<VideoInfo | null>;
  extractFrames?: (
    videoPath: string,
    outputDir: string,
    options: ExtractFramesOptions
  ) => Promise<FrameExtractionResult>;
  analyzeFrame?: (
    framePath: string,
    prompt: string
  ) => Promise<FrameAnalysisResult>;
}

interface ExtractedFrameInfo {
  path: string;
  timestamp: number;
}

/**
 * U-03（2026-10-19）：`video_analysis` 的**模型可见出参结构**（JSON Schema），
 * 与成功分支 `data` 逐字段对齐（失败分支 `data` 为 null）。
 */
const VIDEO_ANALYSIS_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: '视频分析汇总（多行文本）' },
    frameCount: { type: 'number', description: '成功分析的关键帧数' },
    frames: {
      type: 'array',
      description: '逐帧分析结果',
      items: {
        type: 'object',
        properties: {
          index: { type: 'number', description: '帧序号' },
          timestamp: { type: 'number', description: '帧时间戳（秒）' },
          analysis: { type: 'string', description: '该帧的视觉分析文本' },
        },
        required: ['index', 'timestamp', 'analysis'],
      },
    },
    durationMs: { type: 'number', description: '分析总耗时（毫秒）' },
  },
  required: ['summary', 'frameCount', 'frames', 'durationMs'],
};

function normalizeMode(value: unknown): VideoAnalysisMode | null {
  if (value === undefined || value === null || value === '') return 'auto';
  if (typeof value !== 'string') return null;
  const mode = value.trim().toLowerCase();
  return mode === 'summary' || mode === 'frames' || mode === 'auto'
    ? mode
    : null;
}

export class VideoAnalysisTool extends BaseTool {
  name = TOOL_NAME_CONSTANTS.video_analysis;

  description =
    'Analyze video content by extracting key frames and describing each frame ' +
    'with the configured AI vision model. ' +
    'Supports mp4, webm, mov, avi, mkv, mpeg up to 50MB.';

  /** U-03（2026-10-19）：模型可见出参结构（summary/frameCount/frames/durationMs） */
  override outputJsonSchema = VIDEO_ANALYSIS_OUTPUT_JSON_SCHEMA;

  params: ToolParam[] = [
    {
      name: 'videoPath',
      type: 'string',
      description: 'Path to the video file',
      required: true,
    },
    {
      name: 'mode',
      type: 'string',
      enum: ['summary', 'frames', 'auto'],
      description:
        'Analysis mode: summary (aggregated), frames (per-frame), auto (default)',
      required: false,
      default: 'auto',
    },
    {
      name: 'maxFrames',
      type: 'number',
      description: 'Maximum frames to extract (default 10)',
      required: false,
      default: 10,
    },
    {
      name: 'prompt',
      type: 'string',
      description: 'Custom prompt for AI vision analysis',
      required: false,
    },
  ];

  private readonly deps: Required<VideoAnalysisDeps>;

  constructor(deps: VideoAnalysisDeps = {}) {
    super();
    this.deps = {
      getVideoInfo:
        deps.getVideoInfo ?? ((videoPath) => videoProcessor.getInfo(videoPath)),
      extractFrames:
        deps.extractFrames ??
        ((videoPath, outputDir, options) =>
          videoProcessor.extractFrames(videoPath, outputDir, options)),
      // 视觉域共享服务（不再直接依赖 ImageAnalysisTool 工具类，R49）
      analyzeFrame:
        deps.analyzeFrame ??
        ((framePath, prompt) =>
          analyzeImageFileWithCloudVision({
            filePath: framePath,
            prompt,
            purpose: 'vision',
          })),
    };
  }

  async execute(
    input: VideoAnalysisInput,
    _context: ToolUseContext
  ): Promise<ToolResult> {
    const startTime = Date.now();
    const params = (input ?? {}) as Partial<VideoAnalysisInput>;
    const rawVideoPath = params.videoPath;
    if (!rawVideoPath || typeof rawVideoPath !== 'string') {
      return this.failure('videoPath is required', 'tool_error');
    }

    const safePath = resolveReadablePath(rawVideoPath);
    if (!safePath.valid) {
      logger.warn('VideoAnalysisTool · 视频路径不安全', {
        videoPath: rawVideoPath,
        error: safePath.error,
      });
      return this.failure(safePath.error || '视频路径不安全', 'tool_error');
    }
    const videoPath = safePath.path!;
    // Issue #1670：mode 运行期白名单（summary/frames/auto，大小写不敏感），非法值不得静默回退 auto
    const mode = normalizeMode(params.mode);
    if (!mode) {
      return this.failure(
        `Unsupported mode: ${String(params.mode)}`,
        'tool_error'
      );
    }
    const maxFrames = clampVideoFrameCount(params.maxFrames);
    const prompt =
      typeof params.prompt === 'string' && params.prompt.trim().length > 0
        ? params.prompt.trim()
        : DEFAULT_FRAME_VISION_PROMPT;

    logger.info('VideoAnalysisTool.execute()', {
      videoPath,
      mode,
      maxFrames,
    });

    const validationError = this.validateVideo(videoPath);
    if (validationError) {
      return this.failure(validationError.error, validationError.failureKind);
    }

    let videoInfo: VideoInfo | null = null;
    try {
      videoInfo = await this.deps.getVideoInfo(videoPath);
    } catch (err) {
      logger.warn('VideoAnalysisTool · 视频元信息读取失败', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    const outputDir = path.join(resolveTempDir(), 'video-frames', randomUUID());

    try {
      const extraction = await this.deps.extractFrames(videoPath, outputDir, {
        maxFrames,
      });
      if (!extraction.success || extraction.frames.length === 0) {
        const failureKind =
          extraction.errorCode === 'FFMPEG_UNAVAILABLE'
            ? 'env_unavailable'
            : 'tool_error';
        return this.failure(
          extraction.error || '未能从视频中提取到关键帧',
          failureKind
        );
      }

      logger.info('VideoAnalysisTool · 帧提取完成', {
        frameCount: extraction.frames.length,
      });

      const extracted: ExtractedFrameInfo[] = extraction.frames
        .slice(0, maxFrames)
        .map((frame) => ({ path: frame.path, timestamp: frame.timestamp }));

      type FrameOutcome =
        | { index: number; timestamp: number; analysis: string }
        | { index: number; timestamp: number; error: string };
      const outcomes: FrameOutcome[] = new Array(extracted.length);
      let cursor = 0;
      const analyzeWorker = async (): Promise<void> => {
        while (true) {
          const i = cursor++;
          if (i >= extracted.length) return;
          const frame = extracted[i];
          const index = i + 1;
          try {
            const analysis = await this.deps.analyzeFrame(frame.path, prompt);
            if (
              analysis.success &&
              typeof analysis.description === 'string' &&
              analysis.description.trim().length > 0
            ) {
              outcomes[i] = {
                index,
                timestamp: frame.timestamp,
                analysis: analysis.description.trim(),
              };
            } else {
              outcomes[i] = {
                index,
                timestamp: frame.timestamp,
                error: analysis.error || '视觉分析返回空结果',
              };
            }
          } catch (err) {
            outcomes[i] = {
              index,
              timestamp: frame.timestamp,
              error: err instanceof Error ? err.message : String(err),
            };
          }
        }
      };
      // 有界并发 + 按帧序收集（结果顺序不随完成顺序漂移）
      await Promise.all(
        Array.from(
          { length: Math.min(FRAME_ANALYSIS_CONCURRENCY, extracted.length) },
          () => analyzeWorker()
        )
      );

      const frameResults: Array<{
        index: number;
        timestamp: number;
        analysis: string;
      }> = [];
      const failures: Array<{
        index: number;
        timestamp: number;
        error: string;
      }> = [];
      for (const outcome of outcomes) {
        if ('analysis' in outcome) frameResults.push(outcome);
        else failures.push(outcome);
      }

      if (frameResults.length === 0) {
        return this.failure(
          `所有关键帧的视觉分析均失败：${failures[0]?.error ?? '未知错误'}`,
          'tool_error'
        );
      }

      logger.info('VideoAnalysisTool · 帧分析完成', {
        extracted: extracted.length,
        analyzed: frameResults.length,
        failed: failures.length,
      });

      const duration = videoInfo?.duration ?? 0;
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      const header = [
        '=== 视频分析报告 ===',
        `文件: ${path.basename(videoPath)}`,
        `时长: ${this.formatTimestamp(duration)}`,
        `分辨率: ${videoInfo?.width || '?'}x${videoInfo?.height || '?'}`,
        `提取帧数: ${extracted.length}`,
        `成功分析帧数: ${frameResults.length}`,
      ];
      if (failures.length > 0) header.push(`失败帧数: ${failures.length}`);

      const summary =
        mode === 'frames'
          ? [
              ...header,
              '',
              `逐帧分析结果见 frames 字段（共 ${frameResults.length} 帧）。`,
              `分析耗时: ${elapsed}s`,
            ].join('\n')
          : [
              ...header,
              '',
              '帧分析汇总:',
              ...frameResults.map(
                (fr) =>
                  `  [${fr.index}] ${this.formatTimestamp(fr.timestamp)} ${fr.analysis}`
              ),
              ...(failures.length > 0
                ? [
                    '',
                    '失败帧:',
                    ...failures.map(
                      (f) =>
                        `  [${f.index}] ${this.formatTimestamp(f.timestamp)} ${f.error}`
                    ),
                  ]
                : []),
              '',
              `分析耗时: ${elapsed}s`,
            ].join('\n');

      return {
        success: true,
        data: {
          summary,
          frameCount: frameResults.length,
          frames: frameResults,
          durationMs: Date.now() - startTime,
        },
      };
    } finally {
      try {
        fs.rmSync(outputDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  private failure(
    error: string,
    failureKind: ToolResult['failureKind']
  ): ToolResult {
    return { failureKind, success: false, error, data: null };
  }

  /** 验证视频文件 */
  private validateVideo(videoPath: string): {
    error: string;
    failureKind: ToolResult['failureKind'];
  } | null {
    if (!fs.existsSync(videoPath)) {
      return {
        error: `视频文件不存在: ${videoPath}`,
        failureKind: 'not_found',
      };
    }
    const stat = fs.statSync(videoPath);
    if (!stat.isFile()) {
      return { error: `不是文件: ${videoPath}`, failureKind: 'not_found' };
    }

    const ext = path.extname(videoPath).toLowerCase().replace('.', '');
    if (!SUPPORTED_VIDEO_FORMATS.includes(ext)) {
      return {
        error: `不支持的视频格式: .${ext}，支持: ${SUPPORTED_VIDEO_FORMATS.join(', ')}`,
        failureKind: 'tool_error',
      };
    }

    if (stat.size > MAX_VIDEO_SIZE) {
      return {
        error: `视频文件过大: ${(stat.size / 1024 / 1024).toFixed(1)}MB，最大支持 50MB`,
        failureKind: 'tool_error',
      };
    }

    return null;
  }

  /** 格式化时间戳 */
  private formatTimestamp(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${String(s).padStart(2, '0')}`;
  }
}
