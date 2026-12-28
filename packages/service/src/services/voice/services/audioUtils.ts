/**
 * 音频工具函数
 *
 * 提供 PCM 数据处理、采样率转换等通用音频工具。
 * 从 voiceService.ts 提取以减小上帝对象耦合。
 */

/**
 * WAV 文件头固定长度（PCM16 单声道，44 字节）。
 *
 * **唯一真源**（硬编码治理「同名常量」B2b）：原于 `audioPlayer.ts` / `playbackManager.ts` /
 * `ttsProvider.ts` **各写一份**同名常量 ⇒ 统一由此导出（本文件零依赖 ⇒ 作叶子真源，无环风险）。
 */
export const WAV_HEADER_SIZE = 44;

/**
 * 将 PCM Int16 Buffer 转换为归一化 Float64Array
 *
 * 每次返回独立数组，避免连续调用覆盖调用方持有的历史样本；
 * 奇数字节尾部残片按完整样本截断忽略。
 *
 * @param buffer PCM Int16 音频数据
 * @returns 归一化到 [-1, 1] 范围的 Float64Array
 */
export function pcm16BufferToSamples(buffer: Buffer): Float64Array {
  const len = Math.floor(buffer.length / 2);
  const samples = new Float64Array(len);
  for (let i = 0; i < len; i++) {
    samples[i] = buffer.readInt16LE(i * 2) / 32768;
  }
  return samples;
}

/**
 * AudioDeviceManager
 * 音频设备选择管理
 *
 * 枚举系统音频输出/输入设备，提供设备选择接口和配置持久化。
 * 跨平台支持：Windows (PowerShell)、macOS (system_profiler)、Linux (pactl)
 *
 * 参考产品: codex-main tui/src/audio_device.rs
 *
 * P3（2026-08-09）：AudioDeviceManager 类为死代码（全库无消费者）已删除，
 * 仅保留被 audioPlayer 与 voice 桶引用的设备类型定义。
 */

/** 音频设备信息 */
export interface AudioDevice {
  id: string;
  name: string;
  type: 'playback' | 'capture';
  isDefault: boolean;
  isSystemDefault: boolean;
}

/** 音频设备配置持久化结构 */
export interface AudioDeviceConfig {
  preferredPlaybackDevice?: string;
  preferredCaptureDevice?: string;
}
