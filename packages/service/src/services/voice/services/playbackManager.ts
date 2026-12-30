/**
 * PlaybackManager — 音频播放管理器（方案 B）
 *
 * 从 VoiceService 剥离的独立播放管理层，负责：
 * - PCMAudioPlayer 实例管理与生命周期
 * - 音频格式转换（WAV 头剥离 / ffmpeg PCM 转换）
 * - 播放事件发射
 *
 * 职责单一，不涉及 TTS 合成逻辑或队列管理。
 *
 * @example
 *   const pm = new PlaybackManager({ sampleRate: 16000, channels: 1, bitsPerSample: 16 });
 *   pm.onEvent = (event, data) => console.log(event, data);
 *   await pm.play(audioBuffer, 'wav');
 *   pm.destroy();
 */

import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { PCMAudioPlayer } from './audioPlayer';
import { isFFmpegAvailable } from './audioFormatConverter';
import { transcodeToPcm16 } from './audioNormalizer';
import { decodeWav } from './audioPipeline';
import { WAV_HEADER_SIZE } from './audioUtils';

const logger = getLogger('voice:playback');

/** PlaybackManager 配置 */
export interface PlaybackConfig {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
}

/** 播放事件回调类型 */
export type PlaybackEventCallback = (
  event: string,
  data: Record<string, unknown>
) => void;

// WAV 文件头长度已统一到真源 `./audioUtils`（硬编码治理「同名常量」B2b）。

/**
 * 线性插值重采样 PCM16（支持多声道交错），保证播放端按配置采样率播放。
 */
function resamplePcm16(
  pcm: Buffer,
  sourceRate: number,
  targetRate: number,
  channels: number
): Buffer {
  if (
    sourceRate === targetRate ||
    sourceRate <= 0 ||
    targetRate <= 0 ||
    channels <= 0
  ) {
    return pcm;
  }
  const bytesPerFrame = channels * 2;
  const sourceFrames = Math.floor(pcm.length / bytesPerFrame);
  if (sourceFrames <= 1) return pcm;
  const targetFrames = Math.max(
    1,
    Math.round((sourceFrames * targetRate) / sourceRate)
  );
  const out = Buffer.alloc(targetFrames * bytesPerFrame);
  for (let i = 0; i < targetFrames; i++) {
    const srcPos = (i * sourceRate) / targetRate;
    const i0 = Math.min(Math.floor(srcPos), sourceFrames - 1);
    const i1 = Math.min(i0 + 1, sourceFrames - 1);
    const frac = srcPos - i0;
    for (let c = 0; c < channels; c++) {
      const s0 = pcm.readInt16LE(i0 * bytesPerFrame + c * 2);
      const s1 = pcm.readInt16LE(i1 * bytesPerFrame + c * 2);
      const value = Math.max(
        -32768,
        Math.min(32767, Math.round(s0 + (s1 - s0) * frac))
      );
      out.writeInt16LE(value, i * bytesPerFrame + c * 2);
    }
  }
  return out;
}

/**
 * PlaybackManager — 音频播放管理器
 *
 * 封装 PCMAudioPlayer 的完整生命周期，
 * 提供音频格式自动转换和标准化播放接口。
 */
export class PlaybackManager {
  private player: PCMAudioPlayer;
  /** 播放代际：stop/destroy/新 play 使旧 play 的结束/错误事件失效 */
  private playGeneration = 0;

  /** 外部事件回调，由 VoiceService 注入 */
  onEvent: PlaybackEventCallback | null = null;

  /**
   * @param config 播放配置（采样率、声道数、位深）
   */
  constructor(private config: PlaybackConfig) {
    this.player = new PCMAudioPlayer({
      sampleRate: config.sampleRate,
      channels: config.channels,
      bitsPerSample: config.bitsPerSample,
    });
  }

  /** issue #2010：运行时同步播放配置并重建播放器 */
  updateConfig(config: Partial<PlaybackConfig>): void {
    const next = { ...this.config, ...config };
    if (
      next.sampleRate === this.config.sampleRate &&
      next.channels === this.config.channels &&
      next.bitsPerSample === this.config.bitsPerSample
    ) {
      return;
    }
    this.config = next;
    this.player.close();
    this.player = new PCMAudioPlayer({
      sampleRate: next.sampleRate,
      channels: next.channels,
      bitsPerSample: next.bitsPerSample,
    });
  }

  /**
   * 播放音频数据
   *
   * 自动处理格式转换：
   * - WAV 格式 → 剥离 44 字节 WAV 头
   * - 其他格式 → 通过 ffmpeg 转 PCM16
   * - ffmpeg 不可用 → 直接尝试播放原始数据
   *
   * @param audioData 音频 Buffer
   * @param audioFormat 音频格式（'wav' | 'pcm' | 'mp3' | 'opus' 等）
   */
  async play(audioData: Buffer, audioFormat?: string): Promise<void> {
    const generation = ++this.playGeneration;
    const otel = getOTelTracing();
    return otel.wrap(
      {
        name: 'voice.playback.play',
        attributes: {
          audioLength: audioData?.length ?? 0,
          format: audioFormat ?? 'unknown',
        },
      },
      async () => {
        if (!audioData || audioData.length === 0) {
          logger.warn('PlaybackManager · 无音频数据，跳过播放');
          if (generation === this.playGeneration) {
            this.emit('playback:end', { success: false, reason: '无音频数据' });
          }
          return;
        }

        try {
          const pcmData = await this.toPcm(audioData, audioFormat);
          if (generation !== this.playGeneration) return;
          await this.player.play(pcmData);
          if (generation === this.playGeneration) {
            this.emit('playback:end', { success: true });
          }
        } catch (error) {
          if (generation === this.playGeneration) {
            void handleError(error, {
              module: 'services:voice:playbackManager',
              action: 'play',
            });
            this.emit('playback:error', {
              error: error instanceof Error ? error.message : String(error),
            });
          }
          throw error;
        }
      }
    )();
  }

  /**
   * 将任意格式音频转换为 PCM16 裸数据
   *
   * 3.13/P2-9：统一播放解码策略——WAV/PCM 剥离头，其余格式（mp3/opus/m4a 等）
   * 复用 audioNormalizer 的 ffmpeg 管道转 PCM16（无临时文件、单一实现）。
   *
   * @param audioData 原始音频 Buffer
   * @param audioFormat 原始格式
   * @returns PCM16 裸数据 Buffer
   */
  private async toPcm(
    audioData: Buffer,
    audioFormat?: string
  ): Promise<Buffer> {
    if (audioFormat === 'pcm') {
      // 裸 PCM 已由调用方按目标格式提供：不剥头、不再转换
      return audioData;
    }

    if (audioFormat === 'wav') {
      // WAV 格式：使用 decodeWav 解析头部并提取 PCM 数据，按源采样率重采样到播放器配置
      const decoded = decodeWav(audioData);
      if (decoded) {
        const pcm = decoded.pcmData;
        return resamplePcm16(
          pcm,
          decoded.sampleRate,
          this.config.sampleRate,
          decoded.channels
        );
      }
      // 无法解析 WAV 头部时，回退到直接剥离 44 字节
      logger.warn('PlaybackManager · decodeWav 失败，使用固定偏移剥离 WAV 头');
      return this.stripWavHeader(audioData);
    }

    if (await isFFmpegAvailable()) {
      // 非 PCM16 格式（如 MP3/Opus）：ffmpeg 管道转 PCM16 16k mono
      try {
        return await transcodeToPcm16(audioData);
      } catch (error) {
        logger.warn('PlaybackManager · 管道转码失败，返回原始数据', {
          error: error instanceof Error ? error.message : String(error),
        });
        return audioData;
      }
    }

    // ffmpeg 不可用，尝试直接作为 PCM16 播放（可能失败但不崩溃）
    logger.warn('PlaybackManager · ffmpeg 不可用，尝试直接播放');
    return audioData;
  }

  /**
   * 剥离 WAV 文件头，返回裸 PCM16 数据
   * WAV 头固定 44 字节
   */
  private stripWavHeader(wavBuffer: Buffer): Buffer {
    if (wavBuffer.length <= WAV_HEADER_SIZE) {
      return wavBuffer;
    }
    return wavBuffer.subarray(WAV_HEADER_SIZE);
  }

  /**
   * 发射播放事件
   */
  private emit(event: string, data: Record<string, unknown>): void {
    if (this.onEvent) {
      this.onEvent(event, data);
    }
  }

  /**
   * 立即停止当前播放并清空队列
   */
  stop(): void {
    this.playGeneration++;
    this.player.stop();
    this.emit('playback:end', { success: false, reason: 'stopped' });
  }

  /**
   * 销毁播放管理器，释放资源
   */
  destroy(): void {
    this.playGeneration++;
    logger.debug('PlaybackManager · 销毁');
    this.player.close();
    this.onEvent = null;
  }
}
