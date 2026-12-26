/**
 * FFmpegWrapper FFmpeg 封装
 * 对标 OpenClaw 的 FFmpeg 集成
 */
import { spawn } from 'child_process';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error/handleError';

const logger = getLogger('media:ffmpeg');

/** ffprobe 单次调用超时上限（正常毫秒级，给 15s 上限防挂死） */
const FFMPEG_PROBE_TIMEOUT_MS = 15 * 1000;

/**
 * FFmpeg 选项
 */
export interface FFmpegOptions {
  input: string;
  output: string;
  args: string[];
  timeout?: number;
}

/**
 * FFprobe 结果
 */
export interface FFprobeResult {
  streams: Array<{
    index: number;
    codec_type: string;
    codec_name: string;
    width?: number;
    height?: number;
    duration?: number;
  }>;
  format: {
    duration: number;
    size: number;
    bit_rate: number;
  };
}

/**
 * FFmpeg 封装器
 */
export class FFmpegWrapper {
  /** `-fps_mode vfr` 支持缓存（FFmpeg >= 5.1；旧版用 `-vsync vfr`） */
  private fpsModeSupported: boolean | null = null;

  /**
   * 检测当前 ffmpeg 是否支持新式 `-fps_mode vfr`（FFmpeg 9 已移除 `-vsync`）。
   * 通过 `-version` 的退出码判定（不解析版本文案）。
   */
  async supportsFpsMode(): Promise<boolean> {
    if (this.fpsModeSupported !== null) return this.fpsModeSupported;
    const supported = await new Promise<boolean>((resolve) => {
      const proc = spawn(
        'ffmpeg',
        ['-hide_banner', '-loglevel', 'quiet', '-fps_mode', 'vfr', '-version'],
        { stdio: ['ignore', 'ignore', 'ignore'] }
      );
      proc.on('close', (code) => resolve(code === 0));
      proc.on('error', () => resolve(false));
    });
    this.fpsModeSupported = supported;
    return supported;
  }

  /**
   * 运行 FFmpeg
   */
  async run(
    options: FFmpegOptions
  ): Promise<{ success: boolean; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      const args = ['-i', options.input, ...options.args, '-y', options.output];
      const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });

      let stdout = '';
      let stderr = '';

      proc.stdout.on('data', (data: Buffer) => {
        stdout += data.toString();
      });
      proc.stderr.on('data', (data: Buffer) => {
        stderr += data.toString();
      });

      const timer = options.timeout
        ? setTimeout(() => {
            proc.kill();
            resolve({ success: false, stdout, stderr: stderr + '\nTIMEOUT' });
          }, options.timeout)
        : null;

      proc.on('close', (code) => {
        if (timer) clearTimeout(timer);
        resolve({ success: code === 0, stdout, stderr });
      });

      proc.on('error', () => {
        if (timer) clearTimeout(timer);
        resolve({ success: false, stdout, stderr: 'Failed to spawn ffmpeg' });
      });
    });
  }

  /**
   * 运行 FFprobe
   */
  async probe(input: string): Promise<FFprobeResult | null> {
    return new Promise((resolve) => {
      const args = [
        '-v',
        'quiet',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        input,
      ];
      const proc = spawn('ffprobe', args, {
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdout = '';
      let timer: ReturnType<typeof setTimeout> | undefined;

      proc.stdout.on('data', (data: Buffer) => {
        stdout += data.toString();
      });

      // N3 修复：消费 stderr，防 ffprobe 错误输出写满管道缓冲导致阻塞；
      // 加超时保护防 ffprobe 挂死（probe 正常应在毫秒级完成）。
      proc.stderr.on('data', () => {
        /* 仅消费，无需记录 */
      });

      timer = setTimeout(() => {
        proc.kill('SIGKILL');
        resolve(null);
      }, FFMPEG_PROBE_TIMEOUT_MS);

      proc.on('close', (code) => {
        if (timer) clearTimeout(timer);
        if (code !== 0) {
          resolve(null);

          return;
        }

        try {
          resolve(JSON.parse(stdout));
        } catch {
          void handleError(new Error('Failed to parse ffprobe output'), {
            module: 'media:ffmpeg',
            action: 'probeParse',
          });
          resolve(null);
        }
      });

      proc.on('error', () => {
        if (timer) clearTimeout(timer);
        resolve(null);
      });
    });
  }

  /**
   * 检查 FFmpeg 可用性
   */
  async isAvailable(): Promise<boolean> {
    return this.isBinaryAvailable('ffmpeg');
  }

  /** 检查 ffprobe 可用性（视频元信息/时长探测；视觉诊断用） */
  async isProbeAvailable(): Promise<boolean> {
    return this.isBinaryAvailable('ffprobe');
  }

  private async isBinaryAvailable(binary: string): Promise<boolean> {
    return new Promise((resolve) => {
      const proc = spawn(binary, ['-version'], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });

      proc.on('close', (code) => {
        resolve(code === 0);
      });

      proc.on('error', () => {
        resolve(false);
      });
    });
  }
}

export const ffmpegWrapper = new FFmpegWrapper();
