/**
 * 流式 STT 音频滑窗（CS01 单一事实源）
 *
 * `/v1/voice/stt` 的 interim/final 与 `voice_input(action='partial')` 共用同一窗口口径：
 * 单次转写最多取尾部 N 秒 PCM16 16kHz 单声道原始字节，防止内存无限增长与长音频超时。
 */

/** 单次转写最大音频时长（秒） */
export const STT_STREAM_WINDOW_SECONDS = 30;

/** PCM16 16kHz 单声道每秒字节数 */
const PCM16_16K_BYTES_PER_SECOND = 16_000 * 2;

/** 过短音频跳过转写的最小字节阈值（与 STTCache minAudioSize 对齐） */
export const STT_MIN_TRANSCRIBE_BYTES = 256;

/**
 * 截取用于转写的音频快照（超过窗口时只取尾部）
 */
export function trimAudioWindow(
  audio: Buffer,
  maxSeconds: number = STT_STREAM_WINDOW_SECONDS
): Buffer {
  const maxBytes = maxSeconds * PCM16_16K_BYTES_PER_SECOND;
  if (audio.length <= maxBytes) return audio;
  return audio.subarray(audio.length - maxBytes);
}
