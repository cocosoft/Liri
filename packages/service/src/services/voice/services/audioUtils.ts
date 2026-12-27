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
