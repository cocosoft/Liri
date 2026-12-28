/**
 * 音频归一化工具（语音系统升级 3.1 / P0-1）
 *
 * 统一 STT 入口的格式嗅探 + ffmpeg 转码兜底：
 * 前端 MediaRecorder 产出格式因平台而异（webm/ogg/mp4），本地 STT（faster-whisper/SenseVoice）
 * 只认 PCM/WAV，直接投喂会导致 soundfile 解析失败。此处嗅探 magic bytes，
 * 非 PCM/WAV 容器用 ffmpeg 转 PCM16 16kHz mono；ffmpeg 不可用时返回原样
 * （由调用方对 cloud Provider 放行——OpenAI Whisper API 原生支持 webm/ogg）。
 */

import { getSpawnImpl } from '@openliri/infra/utils/spawnPort';

import { getLogger } from '@openliri/infra/monitoring';
import { isFFmpegAvailable } from './audioFormatConverter.js';
import { WAV_HEADER_SIZE } from './audioUtils';

const logger = getLogger('services:voice:services:audioNormalizer');

/** 音频容器类型 */
export type AudioContainer =
  | 'wav'
  | 'webm'
  | 'ogg'
  | 'mp4'
  | 'mp3'
  | 'flac'
  | 'aac'
  | 'wma'
  | 'pcm'
  | 'unknown';

/**
 * 长音频限长（秒，对齐方案 §6 风险缓解承诺）
 * 转码产物超过该时长截断，避免 ffmpeg 对长音频耗时/内存放大。
 */
const MAX_TRANSCRIBE_SECONDS = 30;

/** 限长对应的 PCM16 16kHz mono 字节数 */
const MAX_TRANSCRIBE_BYTES = MAX_TRANSCRIBE_SECONDS * 16000 * 2;

/**
 * 长音频 PCM 限长截断（§6 风险缓解）
 * 转码产物超过 30s（30 * 16kHz * 2B）时保留前段，返回新 Buffer。
 * @param pcm PCM16 16kHz mono 数据
 * @returns 截断后的数据（未超限时原样返回）
 */
export function limitPcmDuration(pcm: Buffer): Buffer {
  if (pcm.length <= MAX_TRANSCRIBE_BYTES) return pcm;
  logger.warn('STT 音频超过 30s 限长，截断至前 30s', {
    outBytes: pcm.length,
    maxBytes: MAX_TRANSCRIBE_BYTES,
  });
  return pcm.subarray(0, MAX_TRANSCRIBE_BYTES);
}

/**
 * 嗅探音频容器（magic bytes）
 * - RIFF....WAVE → wav
 * - OggS → ogg（vorbis/opus）
 * - 1A45DFA3 → webm（EBML/matroska）
 * - ftyp → mp4/m4a
 */
export function detectAudioContainer(buffer: Buffer): AudioContainer {
  if (!buffer || buffer.length < 12) return 'unknown';

  // RIFF | xxxx | WAVE
  if (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46
  ) {
    return buffer.toString('latin1', 8, 12) === 'WAVE' ? 'wav' : 'unknown';
  }
  // OggS
  if (
    buffer[0] === 0x4f &&
    buffer[1] === 0x67 &&
    buffer[2] === 0x67 &&
    buffer[3] === 0x53
  ) {
    return 'ogg';
  }
  // EBML（webm/mkv）
  if (
    buffer[0] === 0x1a &&
    buffer[1] === 0x45 &&
    buffer[2] === 0xdf &&
    buffer[3] === 0xa3
  ) {
    return 'webm';
  }
  // ftyp（mp4/m4a，offset 4）
  if (
    buffer[4] === 0x66 &&
    buffer[5] === 0x74 &&
    buffer[6] === 0x79 &&
    buffer[7] === 0x70
  ) {
    return 'mp4';
  }
  // ASF/WMA GUID：30 26 B2 75 8E 66 CF 11 A6 D9 00 AA 00 62 CE 6C
  if (
    buffer[0] === 0x30 &&
    buffer[1] === 0x26 &&
    buffer[2] === 0xb2 &&
    buffer[3] === 0x75
  ) {
    return 'wma';
  }
  // FLAC：fLaC
  if (buffer.toString('latin1', 0, 4) === 'fLaC') {
    return 'flac';
  }
  // MP3：ID3 标签或 MPEG frame sync（ADTS AAC 先判，避免被 0xFFEx 误判为 MP3）
  if (buffer.toString('latin1', 0, 3) === 'ID3') {
    return 'mp3';
  }
  // ADTS AAC：0xFFF syncword，layer bits=00
  if (buffer[0] === 0xff && (buffer[1] & 0xf6) === 0xf0) {
    return 'aac';
  }
  // MPEG audio frame sync（MP3/MP2/MP1）
  if (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) {
    return 'mp3';
  }
  return 'unknown';
}

/** 归一化结果 */
export interface NormalizedAudio {
  /** 实际用于转录的音频数据 */
  buffer: Buffer;
  /** 原始容器类型 */
  container: AudioContainer;
  /** 是否发生了转码 */
  converted: boolean;
}

/** 将 PCM16 裸数据包装为 WAV（默认 16kHz mono） */
export function encodePcm16Wav(
  pcm: Buffer,
  sampleRate: number = 16000,
  channels: number = 1
): Buffer {
  const header = Buffer.alloc(WAV_HEADER_SIZE);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/**
 * Provider 需要 WAV 时统一转换：
 * - WAV 原样透传；
 * - 裸 PCM（未知容器/已转码 PCM16 16k mono）包装为 WAV；
 * - 未转码的 webm/ogg/mp4 显式抛错，禁止把压缩字节伪装成 WAV。
 */
export function ensureWavContainer(audioData: Buffer): Buffer {
  const container = detectAudioContainer(audioData);
  if (container === 'wav') return audioData;
  if (
    container === 'webm' ||
    container === 'ogg' ||
    container === 'mp4' ||
    container === 'mp3' ||
    container === 'flac' ||
    container === 'aac' ||
    container === 'wma'
  ) {
    throw new Error(
      `音频容器 ${container} 尚未转码为 PCM/WAV，无法按 WAV 传给 Provider`
    );
  }
  return encodePcm16Wav(audioData);
}

/** ffmpeg 管道转换参数 */
export interface FfmpegPipeOptions {
  outputFormat: string;
  sampleRate: number;
  channels: number;
  /** 超时（毫秒），默认 30s */
  timeoutMs?: number;
}

const FFMPEG_PIPE_DEFAULT_TIMEOUT_MS = 30_000;
/** 写入 ffmpeg stdin 的分块大小，避免大音频一次性写入触发背压堆积 */
const FFMPEG_PIPE_CHUNK_BYTES = 64 * 1024;

/**
 * ffmpeg 管道转码（参数数组避免注入，Buffer in / Buffer out）
 * P3：由 transcodeToPcm16 泛化，AudioPipeline.ffmpegConvert 复用（单一实现）
 */
export function ffmpegPipeConvert(
  input: Buffer,
  opts: FfmpegPipeOptions
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const timeoutMs = opts.timeoutMs ?? FFMPEG_PIPE_DEFAULT_TIMEOUT_MS;
    let proc: ReturnType<ReturnType<typeof getSpawnImpl>>;
    try {
      proc = getSpawnImpl()('ffmpeg', [
        '-i',
        'pipe:0',
        '-f',
        opts.outputFormat,
        '-ar',
        String(opts.sampleRate),
        '-ac',
        String(opts.channels),
        'pipe:1',
      ]);
    } catch (spawnError) {
      reject(
        spawnError instanceof Error ? spawnError : new Error(String(spawnError))
      );
      return;
    }
    // ffmpeg 提前退出/取消时 stdin 可能发出 EPIPE 等错误；由 close/error 决定最终结果
    if (typeof proc.stdin?.on === 'function') {
      proc.stdin.on('error', () => {});
    }
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // @ignore-catch — 进程可能已退出
      }
      finish(() =>
        reject(new Error(`ffmpeg 转码超时（${timeoutMs}ms）`))
      );
    }, timeoutMs);

    const chunks: Buffer[] = [];
    proc.stdout!.on('data', (chunk: Buffer) => chunks.push(chunk));
    // stderr 静默消费，错误以退出码判断
    proc.stderr!.on('data', () => {});
    proc.on('error', (err: Error) => finish(() => reject(err)));
    proc.on('close', (code: number | null) => {
      finish(() => {
        if (code === 0) {
          resolve(Buffer.concat(chunks));
        } else {
          reject(new Error(`ffmpeg 转码失败，退出码 ${code}`));
        }
      });
    });
    try {
      let offset = 0;
      const writeNext = (): void => {
        if (settled) return;
        while (offset < input.length) {
          const chunk =
            offset === 0 && input.length <= FFMPEG_PIPE_CHUNK_BYTES
              ? input
              : input.subarray(
                  offset,
                  offset + FFMPEG_PIPE_CHUNK_BYTES
                );
          offset += chunk.length;
          const ok = proc.stdin!.write(chunk);
          if (ok === false && typeof proc.stdin!.once === 'function') {
            proc.stdin!.once('drain', writeNext);
            return;
          }
        }
        proc.stdin!.end();
      };
      if (input.length === 0) {
        proc.stdin!.end();
      } else {
        writeNext();
      }
    } catch (err) {
      finish(() =>
        reject(err instanceof Error ? err : new Error(String(err)))
      );
    }
  });
}

/**
 * 转 PCM16 16kHz mono（ffmpeg 管道，参数数组避免注入）
 * 3.13/P2-9：导出供 PlaybackManager 播放解码复用（单一实现）
 */
export function transcodeToPcm16(input: Buffer): Promise<Buffer> {
  return ffmpegPipeConvert(input, {
    outputFormat: 's16le',
    sampleRate: 16000,
    channels: 1,
  });
}

/**
 * 归一化音频供 STT 使用（3.1 / P0-1）
 * 非 PCM/WAV 容器且 ffmpeg 可用 → 转码；否则原样返回（cloud 兜底）。
 */
export async function normalizeAudioForSTT(
  input: Buffer
): Promise<NormalizedAudio> {
  const container = detectAudioContainer(input);
  if (container === 'wav' || container === 'pcm' || container === 'unknown') {
    return { buffer: input, container, converted: false };
  }

  if (!(await isFFmpegAvailable())) {
    logger.warn(
      '检测到非 WAV 音频且 ffmpeg 不可用，原样透传（cloud Provider 可识别）',
      {
        container,
      }
    );
    return { buffer: input, container, converted: false };
  }

  try {
    const pcm = limitPcmDuration(await transcodeToPcm16(input));
    logger.info('STT 音频已转码', {
      container,
      inBytes: input.length,
      outBytes: pcm.length,
    });
    return { buffer: pcm, container, converted: true };
  } catch (err) {
    logger.warn('STT 音频转码失败，原样透传', {
      container,
      error: err instanceof Error ? err.message : String(err),
    });
    return { buffer: input, container, converted: false };
  }
}
