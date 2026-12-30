/**
 * VideoProcessor 视频处理
 * 对标 OpenClaw 的视频处理能力
 */
import fs from 'fs';
import path from 'path';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error/handleError';
import { ffmpegWrapper, type FFmpegWrapper } from '../ffmpeg/FFmpegWrapper';

const logger = getLogger('media:video');

/** ffmpeg 单次调用超时上限（长视频压缩可能耗时，给 10 分钟上限防挂死） */
const FFMPEG_TIMEOUT_MS = 10 * 60 * 1000;

/** 视频关键帧提取的帧数上限（工具层与 infra 共用同一上限，防整数滥用/长耗时） */
export const MAX_VIDEO_FRAMES = 20;
export const DEFAULT_VIDEO_FRAMES = 10;

/** 可注入的 ffmpeg 端口（默认走 infra 单例；单测用替身避免依赖本机 ffmpeg） */
export type VideoFfmpegPort = Pick<
  FFmpegWrapper,
  'run' | 'probe' | 'isAvailable'
> & {
  supportsFpsMode?: () => Promise<boolean>;
};

export interface ExtractedVideoFrame {
  path: string;
  /** 帧在视频中的时间戳（秒；来自 ffmpeg showinfo，回退时按采样间隔估算） */
  timestamp: number;
}

export type FrameExtractionErrorCode =
  | 'FFMPEG_UNAVAILABLE'
  | 'NO_FRAMES'
  | 'EXTRACT_FAILED';

export interface FrameExtractionResult {
  success: boolean;
  frames: ExtractedVideoFrame[];
  errorCode?: FrameExtractionErrorCode;
  error?: string;
}

export interface ExtractFramesOptions {
  maxFrames?: number;
  timeoutMs?: number;
  sceneThreshold?: number;
}

/**
 * 解析 ffprobe 的 duration（真机实际输出为字符串 `"12.345000"`，也可能为数字 / `N/A`）。
 * 无效值返回 null（不伪造 0）。
 */
export function parseVideoDuration(value: unknown): number | null {
  const numeric =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
}

/** 从 ffmpeg `showinfo` 的 stderr 中按顺序提取每帧 `pts_time`（秒）。 */
export function parseFfmpegShowinfoTimestamps(stderr: string): number[] {
  const stamps: number[] = [];
  const re = /pts_time:\s*(-?\d+(?:\.\d+)?)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(stderr)) !== null) {
    const time = Number(match[1]);
    if (Number.isFinite(time) && time >= 0) stamps.push(time);
  }
  return stamps;
}

/** 帧数夹取：非有限/≤0 回默认值，超过上限夹到上限。 */
export function clampVideoFrameCount(value: unknown): number {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return DEFAULT_VIDEO_FRAMES;
  return Math.min(MAX_VIDEO_FRAMES, Math.max(1, Math.floor(numeric)));
}

/**
 * 视频信息
 */
export interface VideoInfo {
  width: number;
  height: number;
  duration: number;
  format: string;
  codec: string;
  fileSize: number;
}

/**
 * 需要 stderr 的**命令式**操作结果（`trim` / `convert`）。
 *
 * 与 `compress` 等返回 `boolean` 的方法区分：这两类操作失败时错误信息完全在 ffmpeg
 * stderr 里（容器不兼容 / 编码器缺失），丢掉就退化成"一句 Convert failed"。
 */
export interface VideoCommandResult {
  success: boolean;
  stderr: string;
}

/**
 * 处理选项
 */
export interface VideoProcessOptions {
  outputFormat?: string;
  quality?: number;
  maxWidth?: number;
  maxHeight?: number;
  startTime?: number;
  duration?: number;
}

/**
 * 视频处理器
 */
export class VideoProcessor {
  constructor(private readonly ffmpeg: VideoFfmpegPort = ffmpegWrapper) {}

  /**
   * 获取视频信息
   *
   * P2 补充（媒体排查导出笔记）：原实现为 stub（width/height/duration 恒 0、
   * codec 'unknown'），media:info 工具向 LLM/用户展示假数据。
   * 改为 ffprobe 探测真实元信息；ffprobe 不可用时降级为仅基础信息（大小/格式）。
   */
  async getInfo(filePath: string): Promise<VideoInfo | null> {
    try {
      if (!fs.existsSync(filePath)) return null;

      const stat = fs.statSync(filePath);
      const info: VideoInfo = {
        width: 0,
        height: 0,
        duration: 0,
        format: path.extname(filePath).slice(1),
        codec: 'unknown',
        fileSize: stat.size,
      };

      try {
        const probe = await this.ffmpeg.probe(filePath);
        const videoStream = probe?.streams?.find(
          (s) => s.codec_type === 'video'
        );
        const audioStream = probe?.streams?.find(
          (s) => s.codec_type === 'audio'
        );
        const rawDuration = probe?.format?.duration ?? videoStream?.duration;
        info.width = videoStream?.width ?? 0;
        info.height = videoStream?.height ?? 0;
        const duration = parseVideoDuration(rawDuration);
        if (duration !== null) {
          info.duration = duration;
        }
        info.codec =
          videoStream?.codec_name ?? audioStream?.codec_name ?? 'unknown';
      } catch {
        // ffprobe 不可用/解析失败：保留基础信息，时长/尺寸降级 0
      }

      return info;
    } catch {
      void handleError(new Error('Failed to get video info'), {
        module: 'media:video',
        action: 'getInfo',
      });
      return null;
    }
  }

  /**
   * 压缩视频
   */
  async compress(
    inputPath: string,
    outputPath: string,
    options?: VideoProcessOptions
  ): Promise<boolean> {
    // issue #2302：数值参数运行期校验，非法值不调用 ffmpeg
    const isValidNum = (v: unknown): v is number =>
      typeof v === 'number' && Number.isFinite(v);
    if (options?.quality !== undefined) {
      if (
        !isValidNum(options.quality) ||
        options.quality < 0 ||
        options.quality > 100
      ) {
        logger.warn('视频压缩参数非法：quality', {
          quality: options.quality,
        });
        return false;
      }
    }
    for (const [key, value] of [
      ['maxWidth', options?.maxWidth],
      ['maxHeight', options?.maxHeight],
    ] as const) {
      if (value !== undefined) {
        if (!isValidNum(value) || value <= 0 || !Number.isInteger(value)) {
          logger.warn(`视频压缩参数非法：${key}`, { [key]: value });
          return false;
        }
      }
    }
    for (const [key, value] of [
      ['startTime', options?.startTime],
      ['duration', options?.duration],
    ] as const) {
      if (value !== undefined) {
        if (!isValidNum(value) || value < 0) {
          logger.warn(`视频压缩参数非法：${key}`, { [key]: value });
          return false;
        }
      }
    }
    try {
      const args: string[] = [];

      if (options?.maxWidth || options?.maxHeight) {
        const widthExpr = options.maxWidth
          ? `min(${options.maxWidth},iw)`
          : 'iw';
        const heightExpr = options.maxHeight
          ? `min(${options.maxHeight},ih)`
          : 'ih';
        args.push(
          '-vf',
          `scale='${widthExpr}':'${heightExpr}':force_original_aspect_ratio=decrease`
        );
      }

      if (options?.quality !== undefined) {
        const crf = Math.round(51 - (options.quality / 100) * 51);
        args.push('-crf', String(crf));
      }

      if (options?.startTime !== undefined) {
        args.push('-ss', String(options.startTime));
      }

      if (options?.duration !== undefined) {
        args.push('-t', String(options.duration));
      }

      const result = await this.ffmpeg.run({
        input: inputPath,
        output: outputPath,
        args,
        timeout: FFMPEG_TIMEOUT_MS,
      });
      return result.success;
    } catch {
      void handleError(new Error('Failed to compress video'), {
        module: 'media:video',
        action: 'compress',
      });
      return false;
    }
  }

  /**
   * 裁剪视频（流复制，不重编码）。
   *
   * 2026-11-21（C5 媒体实现统一）：原实现内联在 `VideoTool.handleTrim`（自己拼 ffmpeg 参数）
   * ⇒ 模型面有、media 面没有的第二份实现。现收口到本类：任何入口都走这一份。
   */
  async trim(
    inputPath: string,
    outputPath: string,
    options?: { startTime?: number; duration?: number; timeoutMs?: number }
  ): Promise<VideoCommandResult> {
    const args: string[] = [];
    if (options?.startTime !== undefined) {
      args.push('-ss', String(options.startTime));
    }
    if (options?.duration !== undefined) {
      args.push('-t', String(options.duration));
    }
    args.push('-c', 'copy');

    const result = await this.ffmpeg.run({
      input: inputPath,
      output: outputPath,
      args,
      timeout: options?.timeoutMs ?? 120000,
    });
    return { success: result.success, stderr: result.stderr };
  }

  /**
   * 提取视频关键帧（2026-12-25：视频分析能力落地）。
   *
   * 口径：
   * - 优先 scene 检测（`select='gt(scene,...)'` + `showinfo`）拿场景切换帧与**真实时间戳**；
   * - 若 ffmpeg 失败 **或退出码 0 但 0 帧**（静态画面无场景切换）⇒ 清空残留并回退均匀 `fps` 采样，
   *   时间戳优先取 `showinfo`，解析不到时按采样间隔估算；
   * - 全链路走 `spawn`（`ffmpegWrapper.run`）传参数数组，不经过 shell；
   * - 缺 ffmpeg / 无帧 / 提取失败返回结构化 `errorCode`，由上层如实归因。
   */
  async extractFrames(
    inputPath: string,
    outputDir: string,
    options: ExtractFramesOptions = {}
  ): Promise<FrameExtractionResult> {
    const maxFrames = clampVideoFrameCount(options.maxFrames);
    const timeoutMs = options.timeoutMs ?? FFMPEG_TIMEOUT_MS;
    const sceneThreshold = options.sceneThreshold ?? 0.3;

    if (!(await this.ffmpeg.isAvailable())) {
      return {
        success: false,
        frames: [],
        errorCode: 'FFMPEG_UNAVAILABLE',
        error: 'ffmpeg 不可用。请安装 ffmpeg: https://ffmpeg.org/download.html',
      };
    }

    try {
      fs.mkdirSync(outputDir, { recursive: true });
    } catch (err) {
      return {
        success: false,
        frames: [],
        errorCode: 'EXTRACT_FAILED',
        error: `无法创建帧输出目录: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const outputPattern = path.join(outputDir, 'frame-%04d.jpg');
    const collectFrames = (): string[] =>
      fs
        .readdirSync(outputDir)
        .filter((file) => /^frame-\d+\.jpg$/.test(file))
        .sort()
        .map((file) => path.join(outputDir, file));
    const clearFrames = (): void => {
      for (const file of collectFrames()) {
        try {
          fs.rmSync(file, { force: true });
        } catch {
          /* @ignore-catch — 清理单个临时帧失败不影响提取结果与错误归因 */
        }
      }
    };
    // FFmpeg 9 移除了 `-vsync`（真机 2026-12-25 验证），改为按能力选择
    // `-fps_mode vfr`（>=5.1）或旧版 `-vsync vfr`，保持真正的变帧率抽取（避免重复帧）。
    const syncArgs = (await (this.ffmpeg.supportsFpsMode?.() ?? true))
      ? ['-fps_mode', 'vfr']
      : ['-vsync', 'vfr'];
    const runPass = (videoFilter: string) =>
      this.ffmpeg.run({
        input: inputPath,
        output: outputPattern,
        args: ['-vf', videoFilter, ...syncArgs, '-frames:v', String(maxFrames)],
        timeout: timeoutMs,
      });

    try {
      let result = await runPass(
        `select='gt(scene,${sceneThreshold})',scale=1024:-1,showinfo`
      );
      let files = collectFrames();
      let timestamps = parseFfmpegShowinfoTimestamps(result.stderr);
      let duration = 0;

      if (!result.success || files.length === 0) {
        if (files.length > 0) clearFrames();
        const info = await this.getInfo(inputPath);
        duration = info?.duration && info.duration > 0 ? info.duration : 0;
        const interval = duration > 0 ? duration / maxFrames : 1;
        result = await runPass(`fps=1/${interval},scale=1024:-1,showinfo`);
        files = collectFrames();
        timestamps = parseFfmpegShowinfoTimestamps(result.stderr);

        if (!result.success) {
          return {
            success: false,
            frames: [],
            errorCode: 'EXTRACT_FAILED',
            error: result.stderr.trim() || 'ffmpeg 帧提取失败',
          };
        }
        if (files.length === 0) {
          return {
            success: false,
            frames: [],
            errorCode: 'NO_FRAMES',
            error: result.stderr.trim() || '未能从视频中提取到关键帧',
          };
        }
        if (timestamps.length < files.length && duration > 0) {
          timestamps = files.map((_, i) =>
            Math.min(duration, ((i + 0.5) * duration) / files.length)
          );
        }
      } else if (timestamps.length < files.length) {
        const info = await this.getInfo(inputPath);
        duration = info?.duration && info.duration > 0 ? info.duration : 0;
        if (duration > 0) {
          timestamps = files.map((_, i) => (i * duration) / files.length);
        }
      }

      const selected = files.slice(0, maxFrames);
      const frames = selected.map((filePath, index) => ({
        path: filePath,
        timestamp: Math.round((timestamps[index] ?? 0) * 1000) / 1000,
      }));
      return { success: true, frames };
    } catch (err) {
      return {
        success: false,
        frames: [],
        errorCode: 'EXTRACT_FAILED',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * 转换视频容器/编码（沿用 ffmpeg 默认编码参数）。
   *
   * 与 {@link trim} 同源（2026-11-21 C5）：参数构造不再散落在工具层。
   */
  async convert(
    inputPath: string,
    outputPath: string,
    options?: { timeoutMs?: number }
  ): Promise<VideoCommandResult> {
    const result = await this.ffmpeg.run({
      input: inputPath,
      output: outputPath,
      args: [],
      timeout: options?.timeoutMs ?? 300000,
    });
    return { success: result.success, stderr: result.stderr };
  }

  /**
   * 提取音频
   */
  async extractAudio(inputPath: string, outputPath: string): Promise<boolean> {
    try {
      // Issue #1498：编码参数按输出扩展名选择，且统一走注入的 ffmpeg 端口
      const ext = path.extname(outputPath).toLowerCase();
      let args: string[];
      if (ext === '' || ext === '.wav') {
        // 默认/ WAV：16kHz 单声道 PCM（语音识别/ASR 的常用输入格式）
        args = ['-vn', '-acodec', 'pcm_s16le', '-ar', '16000', '-ac', '1'];
      } else if (ext === '.mp3') {
        args = ['-vn', '-acodec', 'libmp3lame', '-b:a', '128k'];
      } else if (ext === '.m4a' || ext === '.aac') {
        args = ['-vn', '-acodec', 'aac', '-b:a', '128k'];
      } else {
        args = ['-vn'];
      }

      const result = await this.ffmpeg.run({
        input: inputPath,
        output: outputPath,
        args,
        timeout: FFMPEG_TIMEOUT_MS,
      });
      return result.success;
    } catch {
      void handleError(new Error('Failed to extract audio'), {
        module: 'media:video',
        action: 'extractAudio',
      });
      return false;
    }
  }

  /**
   * 提取缩略图
   */
  async extractThumbnail(
    inputPath: string,
    outputPath: string,
    time: number = 1
  ): Promise<boolean> {
    try {
      // Issue #1502：统一走注入的 ffmpeg 端口（参数不含 -i/-y，由 wrapper 添加）
      const result = await this.ffmpeg.run({
        input: inputPath,
        output: outputPath,
        args: ['-ss', String(time), '-vframes', '1'],
        timeout: FFMPEG_TIMEOUT_MS,
      });
      return result.success;
    } catch {
      void handleError(new Error('Failed to extract thumbnail'), {
        module: 'media:video',
        action: 'extractThumbnail',
      });
      return false;
    }
  }
}

export const videoProcessor = new VideoProcessor();
