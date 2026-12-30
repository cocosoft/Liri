/**
 * TTS 插件化提供者系统
 *
 * 定义 TTS 提供者接口和注册表，支持插件式扩展。
 * 内置提供者：Edge（微软神经网络语音）、None（静默占位）。
 *
 * 用法：
 * ```ts
 * import { TTSRegistry, EdgeTTSProvider } from './ttsProvider';
 *
 * TTSRegistry.register(new EdgeTTSProvider());
 * await TTSRegistry.speak({ text: '你好', voice: 'zh-CN-XiaoxiaoNeural' });
 * ```
 */

import { createHash } from 'crypto';

import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import type {
  TTSVoice,
  TTSSpeakOptions,
  TTSSpeakResult,
  TTSProvider,
} from './ttsTypes';
import { TTSQueuePriority } from './ttsTypes';
export type {
  TTSVoice,
  TTSSpeakOptions,
  TTSSpeakResult,
  TTSProvider,
} from './ttsTypes';
export { TTSQueuePriority } from './ttsTypes';

import { EdgeTTSProvider } from './edgeTTSProvider';
import { WAV_HEADER_SIZE } from './audioUtils';
import { ffmpegPipeConvert } from './audioNormalizer';
export { EdgeTTSProvider };

const logger = getLogger('voice:ttsProvider');

/**
 * TTS 缓存配置
 */
interface TTSCacheConfig {
  /** 最大缓存条目数，默认 100 */
  maxEntries: number;
  /** 缓存 TTL（毫秒），默认 10 分钟 */
  ttlMs: number;
  /** 缓存音频总字节预算，默认 32MB */
  maxBytes: number;
}

/**
 * TTS 缓存条目
 */
interface TTSCacheEntry {
  result: TTSSpeakResult;
  cachedAt: number;
  hits: number;
}

/**
 * TTS 音频 LRU 缓存
 *
 * 以文本 + 参数复合指纹为键，避免重复合成相同内容。
 * 使用 Map 的插入顺序实现 LRU 驱逐。
 */
class TTSCache {
  private store = new Map<string, TTSCacheEntry>();
  private config: TTSCacheConfig;

  constructor(config?: Partial<TTSCacheConfig>) {
    this.config = {
      maxEntries: 100,
      ttlMs: 10 * 60 * 1000,
      maxBytes: 32 * 1024 * 1024,
      ...config,
    };
  }

  /** 更新缓存配置并立即按新预算驱逐（#1946：参数校验） */
  configure(config: Partial<TTSCacheConfig>): void {
    if (
      config.maxEntries !== undefined &&
      (!Number.isInteger(config.maxEntries) || config.maxEntries <= 0)
    ) {
      throw new RangeError('maxEntries 必须为正整数');
    }
    if (
      config.maxBytes !== undefined &&
      (!Number.isInteger(config.maxBytes) || config.maxBytes <= 0)
    ) {
      throw new RangeError('maxBytes 必须为正整数');
    }
    if (
      config.ttlMs !== undefined &&
      (!Number.isInteger(config.ttlMs) || config.ttlMs <= 0)
    ) {
      throw new RangeError('ttlMs 必须为正整数');
    }
    this.config = { ...this.config, ...config };
    this.evictIfNeeded();
  }

  /**
   * 生成缓存键
   *
   * 复合键：Provider + 文本 SHA-256 + 语音 + 语言 + 语速 + 格式。
   * 3.6/P2-3：键含 Provider，避免相同文本在不同 Provider 下的合成结果互相污染；
   * `v2` 前缀使存量缓存键一次性失效。
   */
  private buildKey(options: TTSSpeakOptions, providerName?: string): string {
    const textHash = createHash('sha256')
      .update(options.text)
      .digest('hex')
      .slice(0, 32);
    const voice = options.voice || '';
    const lang = options.language || '';
    const speed = options.speed ?? 1.0;
    const fmt = options.format || '';
    return `v2|${providerName || ''}:${textHash}:${voice}:${lang}:${speed}:${fmt}`;
  }

  /** 返回结果副本，避免调用方原地修改音频 Buffer/结果对象污染缓存 */
  private cloneResult(result: TTSSpeakResult): TTSSpeakResult {
    return {
      ...result,
      ...(result.audioData ? { audioData: Buffer.from(result.audioData) } : {}),
      ...(result.voice ? { voice: { ...result.voice } } : {}),
    };
  }

  /**
   * 获取缓存
   */
  get(
    options: TTSSpeakOptions,
    providerName?: string
  ): TTSSpeakResult | undefined {
    const key = this.buildKey(options, providerName);
    const entry = this.store.get(key);
    if (!entry) return undefined;

    // TTL 过期检查
    if (Date.now() - entry.cachedAt > this.config.ttlMs) {
      this.store.delete(key);
      return undefined;
    }

    // LRU 更新
    this.store.delete(key);
    this.store.set(key, entry);
    entry.hits++;

    logger.debug('TTSCache · 命中缓存', {
      key: key.slice(0, 16),
      hits: entry.hits,
    });
    return this.cloneResult(entry.result);
  }

  /**
   * 写入缓存
   */
  set(
    options: TTSSpeakOptions,
    result: TTSSpeakResult,
    providerName?: string
  ): void {
    if (!result.success || !result.audioData) return;
    // 单条音频超过总预算则不缓存，避免写入后立即被驱逐
    if (result.audioData.length > this.config.maxBytes) return;

    const key = this.buildKey(options, providerName);

    if (this.store.has(key)) {
      this.store.delete(key);
    }

    this.store.set(key, {
      result: this.cloneResult(result),
      cachedAt: Date.now(),
      hits: 0,
    });

    this.evictIfNeeded();
  }

  private totalAudioBytes(): number {
    let total = 0;
    for (const entry of this.store.values()) {
      total += entry.result.audioData?.length ?? 0;
    }
    return total;
  }

  /**
   * LRU 驱逐（条目数 + 音频总字节预算）
   */
  private evictIfNeeded(): void {
    while (
      this.store.size > this.config.maxEntries ||
      this.totalAudioBytes() > this.config.maxBytes
    ) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      this.store.delete(oldestKey);
    }
  }

  /** 清空缓存 */
  clear(): void {
    this.store.clear();
  }

  /** 缓存大小 */
  get size(): number {
    return this.store.size;
  }

  /** 缓存统计 */
  getStats(): { size: number; hitRatio: number } {
    let totalHits = 0;
    for (const entry of this.store.values()) {
      totalHits += entry.hits;
    }
    return {
      size: this.store.size,
      hitRatio:
        this.store.size > 0 ? totalHits / (totalHits + this.store.size) : 0,
    };
  }
}

// ===========================================================
// TTS 优先级队列
// ===========================================================

/**
 * TTS 队列配置
 */
interface TTSQueueConfig {
  /** 是否启用队列（3.7/P2-4：默认 true，串行化并发合成、保证顺序） */
  enabled: boolean;
  /** 队列处理并发数（默认 1，串行处理） */
  concurrency: number;
}

/** TTS 队列条目 */
interface TTSQueueItem {
  /** 合成选项 */
  options: TTSSpeakOptions;
  /** 提供者名称 */
  providerName?: string;
  /** 是否跳过缓存 */
  skipCache: boolean;
  /** 完成回调 */
  resolve: (result: TTSSpeakResult) => void;
  /** 失败回调 */
  reject: (error: Error) => void;
  /** 等待期间取消信号的监听句柄（出队/清理时移除） */
  abortHandler?: () => void;
}

/**
 * TTS 优先级队列
 *
 * 按优先级（数字越小优先级越高）出队，同优先级 FIFO。
 * 支持可配置并发数，默认串行处理。
 */
class TTSPriorityQueue {
  /** 按优先级分组的队列（Map<priority, TTSQueueItem[]>） */
  private queues: Map<number, TTSQueueItem[]> = new Map();
  /** 当前活跃处理数 */
  private active: number = 0;
  /** 配置 */
  private config: TTSQueueConfig;

  /** 累计入队数 */
  private totalEnqueued: number = 0;
  /** 累计完成数 */
  private totalProcessed: number = 0;
  /** 累计失败数 */
  private totalFailed: number = 0;

  constructor(config?: Partial<TTSQueueConfig>) {
    this.config = {
      enabled: true,
      concurrency: 1,
      ...config,
    };
  }

  /**
   * 更新配置
   */
  configure(config: Partial<TTSQueueConfig>): void {
    // #1944：校验 concurrency/enabled，避免并发 0/NaN 导致任务永久挂起
    if (
      config.concurrency !== undefined &&
      (!Number.isInteger(config.concurrency) || config.concurrency <= 0)
    ) {
      throw new RangeError('concurrency 必须为正整数');
    }
    if (config.enabled !== undefined && typeof config.enabled !== 'boolean') {
      throw new RangeError('enabled 必须为布尔值');
    }
    Object.assign(this.config, config);
    // 调高并发/重新启用后立即按新容量调度等待项
    this.processNext();
  }

  /**
   * 获取当前配置
   */
  getConfig(): TTSQueueConfig {
    return { ...this.config };
  }

  /**
   * 入队
   *
   * @param item 队列条目
   */
  enqueue(item: TTSQueueItem): void {
    const signal = item.options.signal;
    if (signal?.aborted) {
      item.reject(new Error('TTS 合成已被用户取消'));
      this.totalFailed++;
      return;
    }

    const priority = item.options.priority ?? TTSQueuePriority.NORMAL;
    const queue = this.queues.get(priority);
    if (queue) {
      queue.push(item);
    } else {
      this.queues.set(priority, [item]);
    }

    if (signal) {
      const onAbort = (): void => {
        this.detachAbort(item);
        if (this.removeQueuedItem(item)) {
          item.reject(new Error('TTS 合成已被用户取消'));
          this.totalFailed++;
        }
      };
      item.abortHandler = onAbort;
      signal.addEventListener('abort', onAbort, { once: true });
    }

    this.totalEnqueued++;
    this.processNext();
  }

  /** 移除条目的 abort 监听，避免出队/清理后误触发或泄漏 */
  private detachAbort(item: TTSQueueItem): void {
    const signal = item.options.signal;
    if (signal && item.abortHandler) {
      signal.removeEventListener('abort', item.abortHandler);
    }
    item.abortHandler = undefined;
  }

  /** 从等待队列移除指定条目；已出队/处理中返回 false */
  private removeQueuedItem(item: TTSQueueItem): boolean {
    for (const [priority, queue] of this.queues) {
      const index = queue.indexOf(item);
      if (index !== -1) {
        queue.splice(index, 1);
        if (queue.length === 0) this.queues.delete(priority);
        return true;
      }
    }
    return false;
  }

  /**
   * 处理下一个条目
   */
  private processNext(): void {
    while (this.active < this.config.concurrency) {
      const item = this.dequeue();
      if (!item) break;

      this.active++;
      this.processItem(item);
    }
  }

  /**
   * 出队 — 取优先级最高的第一个条目
   */
  private dequeue(): TTSQueueItem | undefined {
    const priorities = Array.from(this.queues.keys()).sort((a, b) => a - b);
    for (const p of priorities) {
      const queue = this.queues.get(p)!;
      if (queue.length > 0) {
        const item = queue.shift()!;
        if (queue.length === 0) this.queues.delete(p);
        this.detachAbort(item);
        return item;
      }
      // 空队列清理
      this.queues.delete(p);
    }
    return undefined;
  }

  /**
   * 处理单个条目
   */
  private async processItem(item: TTSQueueItem): Promise<void> {
    // 3.7/P2-4：入队后被取消的任务直接拒绝，不进入合成
    if (item.options.signal?.aborted) {
      item.reject(new Error('TTS 合成已被用户取消'));
      this.totalFailed++;
    } else {
      try {
        const result = await TTSRegistry.speakInternal(
          item.options,
          item.providerName,
          item.skipCache
        );
        item.resolve(result);
        this.totalProcessed++;
      } catch (error) {
        item.reject(error instanceof Error ? error : new Error(String(error)));
        this.totalFailed++;
      }
    }
    this.active--;
    this.processNext();
  }

  /**
   * 获取队列统计
   */
  getStats(): {
    enabled: boolean;
    queued: number;
    active: number;
    totalEnqueued: number;
    totalProcessed: number;
    totalFailed: number;
  } {
    let queued = 0;
    for (const queue of this.queues.values()) {
      queued += queue.length;
    }
    return {
      enabled: this.config.enabled,
      queued,
      active: this.active,
      totalEnqueued: this.totalEnqueued,
      totalProcessed: this.totalProcessed,
      totalFailed: this.totalFailed,
    };
  }

  /**
   * 清空队列（拒绝所有等待中的条目）
   */
  clear(): void {
    let cleared = 0;
    for (const queue of this.queues.values()) {
      for (const item of queue) {
        this.detachAbort(item);
        item.reject(new Error('TTS 队列已清空'));
        cleared++;
      }
    }
    this.queues.clear();
    this.totalFailed += cleared;
  }
}

/** 默认 TTS 队列实例 */
const ttsQueue = new TTSPriorityQueue();

/**
 * 文本分片配置
 */
interface ChunkConfig {
  /** 每片最大字符数，默认 1000 */
  maxChunkSize: number;
  /** 并行合成最大并发数，默认 3 */
  maxConcurrency: number;
  /** 分片间交叉淡化时长（毫秒），默认 50 */
  crossFadeMs: number;
}

// WAV 文件头长度已统一到真源 `./audioUtils`（硬编码治理「同名常量」B2b）。

/**
 * 从 WAV Buffer 中提取 PCM 数据（跳过 44 字节头部）
 */
function extractPCMFromWav(wavBuffer: Buffer): Buffer {
  if (wavBuffer.length < WAV_HEADER_SIZE) return wavBuffer;
  const headerId = wavBuffer.toString('ascii', 0, 4);
  if (headerId !== 'RIFF') return wavBuffer;
  return wavBuffer.subarray(WAV_HEADER_SIZE);
}

/**
 * 构建 WAV 文件头
 *
 * @param dataLen PCM 数据长度
 * @param sampleRate 采样率
 * @param channels 声道数
 * @param bitsPerSample 位深
 * @returns 44 字节 WAV 头
 */
function buildWavHeader(
  dataLen: number,
  sampleRate: number,
  channels: number,
  bitsPerSample: number
): Buffer {
  const buf = Buffer.alloc(WAV_HEADER_SIZE);
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;

  // RIFF header
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write('WAVE', 8, 'ascii');

  // fmt chunk
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // chunk size
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);

  // data chunk
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataLen, 40);

  return buf;
}

/**
 * 判断 PCM 帧是否为静音段
 *
 * @param pcmData PCM16 s16le Buffer
 * @param startSample 起始样本索引
 * @param numSamples 检测样本数
 * @param threshold RMS 阈值，默认 0.01
 * @returns 是否静音
 */
function isSilentSegment(
  pcmData: Buffer,
  startSample: number,
  numSamples: number,
  threshold: number = 0.01
): boolean {
  let sumSq = 0;
  let count = 0;
  const end = Math.min(
    startSample + numSamples,
    Math.floor(pcmData.length / 2)
  );
  for (let i = startSample; i < end; i++) {
    const sample = pcmData.readInt16LE(i * 2) / 32768;
    sumSq += sample * sample;
    count++;
  }
  if (count === 0) return true;
  const rms = Math.sqrt(sumSq / count);
  return rms < threshold;
}

/**
 * 从 WAV 头中提取采样率
 *
 * @param wavBuffer 完整 WAV 文件 Buffer
 * @returns 采样率（Hz），非 WAV 格式返回默认 24000
 */
function getSampleRateFromWav(wavBuffer: Buffer): number {
  if (wavBuffer.length < WAV_HEADER_SIZE) return 24000;
  const headerId = wavBuffer.toString('ascii', 0, 4);
  if (headerId !== 'RIFF') return 24000;
  return wavBuffer.readUInt32LE(24);
}

/**
 * 对 PCM16 音频进行线性插值重采样
 *
 * 将源采样率的音频线性插值到目标采样率。
 * 采用线性插值在质量与计算开销之间取得平衡。
 *
 * @param pcmData PCM16 s16le 原始音频数据（不含 WAV 头）
 * @param sourceRate 源采样率（Hz）
 * @param targetRate 目标采样率（Hz）
 * @returns 重采样后的 PCM16 Buffer
 */
function resampleToTargetRate(
  pcmData: Buffer,
  sourceRate: number,
  targetRate: number
): Buffer {
  if (sourceRate === targetRate || sourceRate <= 0 || targetRate <= 0) {
    return pcmData;
  }

  const sourceLength = Math.floor(pcmData.length / 2);
  if (sourceLength <= 1) return pcmData;

  const targetLength = Math.round(sourceLength * (targetRate / sourceRate));
  const out = Buffer.alloc(targetLength * 2);
  const ratio = sourceRate / targetRate;

  for (let i = 0; i < targetLength; i++) {
    const srcPos = i * ratio;
    const srcIndex = Math.floor(srcPos);
    const frac = srcPos - srcIndex;

    if (srcIndex >= sourceLength - 1) {
      // 边界：直接复制最后一个样本
      out.writeInt16LE(pcmData.readInt16LE((sourceLength - 1) * 2), i * 2);
    } else {
      // 线性插值
      const s0 = pcmData.readInt16LE(srcIndex * 2);
      const s1 = pcmData.readInt16LE((srcIndex + 1) * 2);
      const sample = Math.round(s0 + (s1 - s0) * frac);
      out.writeInt16LE(Math.max(-32768, Math.min(32767, sample)), i * 2);
    }
  }

  return out;
}

/**
 * 交叉淡化拼接两段 PCM16 音频
 *
 * 如果拼接点落在静音段，则跳过交叉淡化以节省计算。
 *
 * @param left 前一段 PCM16 Buffer
 * @param right 后一段 PCM16 Buffer
 * @param fadeMs 交叉淡化时长（毫秒）
 * @param sampleRate 采样率，默认 24000
 * @returns 拼接后的 PCM16 Buffer
 */
function crossFade(
  left: Buffer,
  right: Buffer,
  fadeMs: number,
  sampleRate: number = 24000
): Buffer {
  const fadeSamples = Math.min(
    Math.round((fadeMs / 1000) * sampleRate),
    Math.floor(left.length / 2),
    Math.floor(right.length / 2)
  );

  if (fadeSamples <= 0) {
    return Buffer.concat([left, right]);
  }

  const leftSampleCount = Math.floor(left.length / 2);
  const rightSampleCount = Math.floor(right.length / 2);

  // 如果拼接点落在静音段，跳过交叉淡化
  const overlapStart = leftSampleCount - fadeSamples;
  if (
    isSilentSegment(right, 0, fadeSamples) ||
    isSilentSegment(left, overlapStart, fadeSamples)
  ) {
    return Buffer.concat([left, right]);
  }

  const outSampleCount = leftSampleCount + rightSampleCount - fadeSamples;
  const out = Buffer.alloc(outSampleCount * 2);

  // 左段（不含淡化区域）
  for (let i = 0; i < overlapStart; i++) {
    out.writeInt16LE(left.readInt16LE(i * 2), i * 2);
  }

  // 交叉淡化区域
  for (let i = 0; i < fadeSamples; i++) {
    const leftSample = left.readInt16LE((overlapStart + i) * 2);
    const rightSample = right.readInt16LE(i * 2);
    const t = i / fadeSamples;
    const blended = Math.round(leftSample * (1 - t) + rightSample * t);
    out.writeInt16LE(blended, (overlapStart + i) * 2);
  }

  // 右段（不含淡化区域）
  for (let i = fadeSamples; i < rightSampleCount; i++) {
    out.writeInt16LE(right.readInt16LE(i * 2), (overlapStart + i) * 2);
  }

  return out;
}

/**
 * TTS 长文本分片合成器
 */
class ChunkedSynthesizer {
  private config: ChunkConfig;

  constructor(config?: Partial<ChunkConfig>) {
    this.config = {
      maxChunkSize: 1000,
      maxConcurrency: 3,
      crossFadeMs: 50,
      ...config,
    };
  }

  configure(config: Partial<ChunkConfig>): void {
    this.config = { ...this.config, ...config };
  }

  /**
   * 按分隔符优先级切分文本
   *
   * 分隔符优先级：
   *   1. 句子结束（！？。\n）
   *   2. 从句分隔（；，、）
   *   3. 短语分隔（),) 空格）
   *   4. 硬截断（不跨词）
   */
  splitText(text: string): string[] {
    if (text.length <= this.config.maxChunkSize) {
      return [text];
    }

    const chunks: string[] = [];
    const remaining = text;

    const delimitersPriority = [
      /(?<=[！？。\n])/g,
      /(?<=[；，、])/g,
      /(?<=[),)])/g,
      /(?<=[\s])/g,
    ];

    let pos = 0;
    while (pos < remaining.length) {
      const end = Math.min(pos + this.config.maxChunkSize, remaining.length);
      let splitPos = end;

      if (end < remaining.length) {
        // 尝试按分隔符切分
        for (const delim of delimitersPriority) {
          // 在 [pos, end] 范围内找到最后一个分隔符
          const segment = remaining.slice(pos, end);
          const matches = [...segment.matchAll(delim)];
          if (matches.length > 0) {
            const lastMatch = matches[matches.length - 1];
            splitPos = pos + (lastMatch.index ?? 0) + lastMatch[0].length;
            break;
          }
        }
      }

      // 避免硬切点劈开 UTF-16 代理对（emoji 等增补平面字符）
      if (splitPos < remaining.length && splitPos > pos) {
        const prev = remaining.charCodeAt(splitPos - 1);
        const next = remaining.charCodeAt(splitPos);
        if (
          prev >= 0xd800 &&
          prev <= 0xdbff &&
          next >= 0xdc00 &&
          next <= 0xdfff
        ) {
          if (splitPos - 1 > pos) splitPos -= 1;
          else splitPos += 1;
        }
      }

      let chunk = remaining.slice(pos, splitPos);

      // 语义边界修补只在“后面还有内容”时执行；修补裁掉的尾部必须留给下一片
      if (splitPos < remaining.length) {
        const repaired = this.repairBoundary(chunk);
        if (repaired.trim().length > 0) {
          const dropped = chunk.length - repaired.length;
          if (dropped > 0 && splitPos - dropped > pos) {
            splitPos -= dropped;
            chunk = repaired;
          } else if (dropped === 0) {
            chunk = repaired;
          }
        }
      }

      chunks.push(chunk);
      pos = splitPos;
    }

    return chunks.filter((c) => c.trim().length > 0);
  }

  /**
   * 语义边界修补
   *
   * 边界修复的最大回退字符数，防止过度修剪导致分片过小。
   * 原文超过此长度的边界元素将被保留在当前片，由后续分片自然承接。
   */
  private static readonly MAX_BOUNDARY_BACKTRACK = 100;

  /**
   * 语义边界修补
   *
   * 规则：
   *   - 括号配对：左括号必须与右括号在同一片
   *   - 引号不跨片：成对引号不跨片截断
   *   - 数字+单位不拆分：如 "100 美元" 不跨片
   *   - 英文单词不截断：如果末尾是单词中间，回退到最近空格
   *
   * 所有回退操作限制在 MAX_BOUNDARY_BACKTRACK 字符内。
   */
  private repairBoundary(chunk: string): string {
    // 如果 chunk 很短，无需边界修复
    if (chunk.length <= 1) return chunk;

    // 英文单词不截断
    const trailingWord = chunk.match(/[a-zA-Z]+$/);
    if (trailingWord) {
      const wordStart = chunk.lastIndexOf(trailingWord[0]);
      if (wordStart > 0) {
        const tailLength = chunk.length - wordStart;
        if (tailLength <= ChunkedSynthesizer.MAX_BOUNDARY_BACKTRACK) {
          return chunk.slice(0, wordStart).trimEnd();
        }
      }
    }

    // 数字+单位不拆分
    // 如 "100 美元" — "100" 不截断，"3.14%" 不截断
    const trailingNumber = chunk.match(/\d[\d,.]*$/);
    if (trailingNumber) {
      const numStart = chunk.lastIndexOf(trailingNumber[0]);
      if (numStart > 0) {
        const tailLength = chunk.length - numStart;
        if (tailLength <= ChunkedSynthesizer.MAX_BOUNDARY_BACKTRACK) {
          return chunk.slice(0, numStart).trimEnd();
        }
      }
    }

    // 成对引号不跨片
    const quotePairs: [string, string][] = [
      ['「', '」'],
      ['『', '』'],
      ['"', '"'],
      ['"', '"'],
      ["'", "'"],
    ];
    for (const [open, close] of quotePairs) {
      const openCount = this.countChar(chunk, open);
      const closeCount = this.countChar(chunk, close);
      if (openCount > closeCount) {
        const lastOpen = chunk.lastIndexOf(open);
        if (lastOpen > 0) {
          const tailLength = chunk.length - lastOpen;
          if (tailLength <= ChunkedSynthesizer.MAX_BOUNDARY_BACKTRACK) {
            return chunk.slice(0, lastOpen).trimEnd();
          }
        }
      }
    }

    // 括号未闭合 — 左括号多于右括号时回退
    const bracketPairs: [string, string][] = [
      ['（', '）'],
      ['(', ')'],
    ];
    for (const [open, close] of bracketPairs) {
      const openCount = this.countChar(chunk, open);
      const closeCount = this.countChar(chunk, close);
      if (openCount > closeCount) {
        const lastOpen = chunk.lastIndexOf(open);
        if (lastOpen > 0) {
          const tailLength = chunk.length - lastOpen;
          if (tailLength <= ChunkedSynthesizer.MAX_BOUNDARY_BACKTRACK) {
            return chunk.slice(0, lastOpen).trimEnd();
          }
        }
      }
    }

    return chunk;
  }

  /**
   * 统计字符串中指定字符的出现次数
   */
  private countChar(str: string, char: string): number {
    let count = 0;
    for (let i = 0; i < str.length; i++) {
      if (str[i] === char) count++;
    }
    return count;
  }

  /**
   * 并行合成分片
   *
   * @param chunks 文本分片列表
   * @param options 合成选项（不含 text）
   * @param provider 提供者
   * @returns 合成结果列表
   */
  async synthesizeParallel(
    chunks: string[],
    options: TTSSpeakOptions,
    provider: TTSProvider
  ): Promise<TTSSpeakResult[]> {
    const results: TTSSpeakResult[] = new Array(chunks.length);
    const queue = chunks.map((text, index) => ({ text, index }));
    const inFlight = new Set<Promise<void>>();

    while (queue.length > 0 || inFlight.size > 0) {
      // 填充并发槽位
      while (queue.length > 0 && inFlight.size < this.config.maxConcurrency) {
        const item = queue.shift()!;
        const promise = (async () => {
          // 3.7/P2-4：取消后不再发起新分片合成
          if (options.signal?.aborted) {
            results[item.index] = {
              success: false,
              error: 'TTS 合成已被用户取消',
            };
            return;
          }
          try {
            const result = await provider.speak({
              ...options,
              text: item.text,
            });
            results[item.index] = result;
          } catch (error) {
            results[item.index] = {
              success: false,
              error: `分片合成失败: ${error instanceof Error ? error.message : String(error)}`,
            };
          }
        })();
        inFlight.add(promise);
        promise.finally(() => inFlight.delete(promise));
      }

      // 等待任意一个完成
      if (inFlight.size > 0) {
        await Promise.race(inFlight);
      }
    }

    return results.filter(
      (result): result is TTSSpeakResult => result !== undefined
    );
  }

  /**
   * 拼接多个 WAV 音频 Buffer
   *
   * 将所有 PCM 数据提取后拼接，在分片间插入 50ms 交叉淡化。
   *
   * @param results 合成结果列表
   * @param sampleRate 输出采样率，默认 24000
   * @returns 拼接后的完整 WAV Buffer
   */
  async concatenateResults(
    results: TTSSpeakResult[],
    sampleRate: number = 24000
  ): Promise<Buffer | null> {
    const pcmChunks: Buffer[] = [];

    for (const result of results) {
      if (!result.success || !result.audioData) continue;
      const pcm = await this.decodeResultToPcm(result, sampleRate);
      if (pcm && pcm.length > 0) {
        pcmChunks.push(pcm);
      }
    }

    if (pcmChunks.length === 0) return null;

    // 逐片拼接 + 交叉淡化（结果已按文本索引排序）
    let merged = pcmChunks[0];
    for (let i = 1; i < pcmChunks.length; i++) {
      merged = crossFade(
        merged,
        pcmChunks[i],
        this.config.crossFadeMs,
        sampleRate
      );
    }

    // 加上 WAV 头
    const wavHeader = buildWavHeader(merged.length, sampleRate, 1, 16);
    return Buffer.concat([wavHeader, merged]);
  }

  /**
   * 将单片 Provider 输出解码为目标采样率的 PCM16。
   * - WAV/无头 PCM：按实际采样率重采样；
   * - MP3/Opus 等压缩格式：通过 ffmpeg 管道解码，失败则抛出明确错误，禁止按 PCM 伪造 WAV。
   */
  private async decodeResultToPcm(
    result: TTSSpeakResult,
    targetSampleRate: number
  ): Promise<Buffer> {
    const data = result.audioData!;
    const isRiff = data.length >= 12 && data.toString('ascii', 0, 4) === 'RIFF';
    const format = (result.audioFormat || 'wav').toLowerCase();

    if (isRiff || format === 'wav') {
      const pcm = isRiff ? extractPCMFromWav(data) : data;
      const sourceRate = isRiff ? getSampleRateFromWav(data) : 24000;
      return sourceRate !== targetSampleRate
        ? resampleToTargetRate(pcm, sourceRate, targetSampleRate)
        : pcm;
    }

    if (format === 'pcm' || format === 'pcm16' || format === 's16le') {
      const sourceRate =
        (result as TTSSpeakResult & { sampleRate?: number }).sampleRate ??
        targetSampleRate;
      return sourceRate !== targetSampleRate
        ? resampleToTargetRate(data, sourceRate, targetSampleRate)
        : data;
    }

    return await ffmpegPipeConvert(data, {
      outputFormat: 's16le',
      sampleRate: targetSampleRate,
      channels: 1,
    });
  }

  /**
   * 对分片合成结果的总时长进行估算
   */
  estimateDuration(chunks: string[], options: TTSSpeakOptions): number {
    const totalChars = chunks.reduce((sum, c) => sum + c.length, 0);
    const speed = options.speed ?? 1.0;
    // 中文约 4 字/秒，英文约 3 词/秒，取保守值 5 字/秒
    return totalChars / 5 / speed;
  }
}

/** 默认 TTS 缓存实例 */
const ttsCache = new TTSCache();

/** 默认 TTS 分片合成器实例 */
const chunkedSynthesizer = new ChunkedSynthesizer();

/** 默认分片配置 */
const chunkConfig: ChunkConfig = {
  maxChunkSize: 1000,
  maxConcurrency: 3,
  crossFadeMs: 50,
};

/**
 * TTS 提供者注册表
 */
export class TTSRegistry {
  private static providers: Map<string, TTSProvider> = new Map();
  private static defaultProviderName: string = '';
  /** 3.8/P1-3：Provider 优先级列表（成本从低到高，如 ['edge','piper','openai']），空 = 注册顺序 */
  private static providerPriority: string[] = [];

  /**
   * 配置 Provider 优先级（3.8/P1-3）
   * 影响 VoiceService 故障转移时的选择顺序（同健康评分时优先级高者优先）。
   */
  static setProviderPriority(names: string[]): void {
    TTSRegistry.providerPriority = [...names];
    logger.info('TTS Provider 优先级已配置', { priority: names });
  }

  /**
   * 获取 Provider 优先级列表
   */
  static getProviderPriority(): string[] {
    return [...TTSRegistry.providerPriority];
  }

  /**
   * 注册 TTS 提供者
   */
  static register(provider: TTSProvider, setAsDefault: boolean = false): void {
    const replacing = TTSRegistry.providers.has(provider.name);
    TTSRegistry.providers.set(provider.name, provider);
    if (TTSRegistry.providers.size === 1 || setAsDefault) {
      TTSRegistry.defaultProviderName = provider.name;
    }
    // issue #2530：同名 Provider 替换后旧音频缓存不再可信
    if (replacing) {
      TTSRegistry.clearCache();
    }
  }

  /**
   * 注销 TTS 提供者
   */
  static unregister(name: string): void {
    TTSRegistry.providers.delete(name);
    if (TTSRegistry.defaultProviderName === name) {
      const firstProvider = TTSRegistry.providers.keys().next().value;
      TTSRegistry.defaultProviderName = firstProvider ?? '';
    }
  }

  /**
   * 获取 TTS 提供者
   */
  static getProvider(name?: string): TTSProvider | undefined {
    const providerName = name || TTSRegistry.defaultProviderName;
    return providerName ? TTSRegistry.providers.get(providerName) : undefined;
  }

  /**
   * 获取默认 TTS 提供者
   */
  static getDefaultProvider(): TTSProvider | undefined {
    return TTSRegistry.defaultProviderName
      ? TTSRegistry.providers.get(TTSRegistry.defaultProviderName)
      : undefined;
  }

  /**
   * 获取所有已注册的提供者名称
   */
  static getProviderNames(): string[] {
    return Array.from(TTSRegistry.providers.keys());
  }

  /**
   * 获取所有已注册的提供者详细信息（含支持的格式）
   */
  static getProvidersInfo(): Array<{
    name: string;
    supportedFormats: string[];
  }> {
    return Array.from(TTSRegistry.providers.entries()).map(
      ([name, provider]) => ({
        name,
        supportedFormats: [...provider.supportedFormats],
      })
    );
  }

  /**
   * 获取指定提供者支持的音频格式
   */
  static getSupportedFormats(providerName: string): string[] | undefined {
    const provider = TTSRegistry.providers.get(providerName);
    return provider ? [...provider.supportedFormats] : undefined;
  }

  /**
   * 获取所有提供者的语音列表（按提供者分组）
   */
  static getAllVoices(): Map<string, TTSVoice[]> {
    const result = new Map<string, TTSVoice[]>();
    for (const [name, provider] of TTSRegistry.providers) {
      result.set(name, provider.getVoices());
    }
    return result;
  }

  /**
   * 合成语音（外部入口）
   *
   * 如果 TTS 队列已启用，则走队列调度；否则直接合成。
   * 短文本（≤ maxChunkSize 字）使用缓存，长文本自动走分片合成。
   */
  static async speak(
    options: TTSSpeakOptions,
    providerName?: string,
    skipCache: boolean = false
  ): Promise<TTSSpeakResult> {
    // 队列启用 → 入队等待调度
    if (ttsQueue.getConfig().enabled) {
      return new Promise<TTSSpeakResult>((resolve, reject) => {
        ttsQueue.enqueue({ options, providerName, skipCache, resolve, reject });
      });
    }

    // 队列未启用 → 直接合成（原有行为）
    return TTSRegistry.speakInternal(options, providerName, skipCache);
  }

  /**
   * 合成语音（内部实现）
   *
   * 不涉及队列调度，直接执行合成逻辑。
   * 供 speak() 和 TTSPriorityQueue.processItem() 共用。
   */
  static async speakInternal(
    options: TTSSpeakOptions,
    providerName?: string,
    skipCache: boolean = false
  ): Promise<TTSSpeakResult> {
    const provider = TTSRegistry.getProvider(providerName);
    if (!provider) {
      const error = `TTSRegistry · Provider 不可用${providerName ? `: "${providerName}" 未注册` : '（无默认 Provider）'}`;
      void handleError(new Error(error), {
        module: 'services:voice:ttsProv',
        action: 'Provider 不可用',
        context: { providerName },
      });
      return { success: false, error };
    }

    // 3.7/P2-4：合成开始前检查取消信号
    if (options.signal?.aborted) {
      return { success: false, error: 'TTS 合成已被用户取消' };
    }

    // 长文本自动走分片合成
    if (options.text.length > chunkConfig.maxChunkSize) {
      return TTSRegistry.chunkedSpeak(options, providerName, skipCache);
    }

    // 缓存键使用解析后的真实 Provider，避免默认 Provider 切换后命中旧音频
    const cacheProviderName = providerName ?? provider.name;

    // 缓存检查
    if (!skipCache) {
      const cached = ttsCache.get(options, cacheProviderName);
      if (cached) {
        return cached;
      }
    }

    const otel = getOTelTracing();
    return otel.wrap(
      {
        name: 'voice.registry.tts.speak',
        attributes: {
          provider: providerName ?? provider.name,
          textLength: options.text.length,
        },
      },
      async () => {
        try {
          const result = await provider.speak(options);
          if (!result.success) {
            logger.warn('TTSRegistry · 合成失败', {
              provider: provider.name,
              error: result.error,
            });
            return result;
          }

          // 写入缓存
          ttsCache.set(options, result, cacheProviderName);
          return result;
        } catch (error) {
          void handleError(error, {
            module: 'services:voice:ttsRegistry',
            action: 'speak',
            context: {
              provider: provider.name,
              textLength: options.text.length,
            },
          });
          return {
            success: false,
            error: `TTS 合成失败: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
      }
    )();
  }

  /**
   * 长文本分片合成
   *
   * 将长文本按语义边界切分 → 并行合成分片 → 交叉淡化拼接。
   * 优先使用缓存。
   *
   * @param options 合成选项
   * @param providerName 提供者名称
   * @param skipCache 跳过缓存
   */
  static async chunkedSpeak(
    options: TTSSpeakOptions,
    providerName?: string,
    skipCache: boolean = false
  ): Promise<TTSSpeakResult> {
    const provider = TTSRegistry.getProvider(providerName);
    if (!provider) {
      return {
        success: false,
        error: `TTS 提供者不可用: ${providerName || '默认'}`,
      };
    }

    // 3.7/P2-4：分片合成开始前检查取消信号
    if (options.signal?.aborted) {
      return { success: false, error: 'TTS 合成已被用户取消' };
    }

    const chunks = chunkedSynthesizer.splitText(options.text);
    const totalChars = options.text.length;
    const numChunks = chunks.length;

    logger.info('TTS 分片合成', {
      totalChars,
      numChunks,
      provider: provider.name,
    });

    // 缓存键使用解析后的真实 Provider，避免默认 Provider 切换后命中旧音频
    const cacheProviderName = providerName ?? provider.name;

    // 缓存检查
    if (!skipCache) {
      const cached = ttsCache.get(options, cacheProviderName);
      if (cached) {
        return cached;
      }
    }

    const otel = getOTelTracing();
    return otel.wrap(
      {
        name: 'voice.registry.tts.chunkedSpeak',
        attributes: {
          provider: provider.name,
          totalChars,
          numChunks,
          maxChunkSize: chunkConfig.maxChunkSize,
          maxConcurrency: chunkConfig.maxConcurrency,
        },
      },
      async () => {
        // 并行合成所有分片
        const results = await chunkedSynthesizer.synthesizeParallel(
          chunks,
          options,
          provider
        );

        // 统计失败分片：任一分片失败都显式失败，不返回缺段音频
        const failedChunks = results.filter((r) => !r.success);
        if (failedChunks.length > 0) {
          logger.warn('TTS 分片合成失败', {
            failed: failedChunks.length,
            total: results.length,
            firstError: failedChunks[0]?.error,
          });
          return {
            success: false,
            error: `TTS 分片合成失败（${failedChunks.length}/${results.length} 片）: ${failedChunks[0]?.error ?? '未知错误'}`,
          };
        }

        // 拼接音频（格式/采样率归一化；失败时显式返回错误）
        let mergedAudio: Buffer | null;
        try {
          mergedAudio = await chunkedSynthesizer.concatenateResults(results);
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          void handleError(error, {
            module: 'services:voice:ttsProv',
            action: '分片解码失败',
          });
          return {
            success: false,
            error: `TTS 分片音频解码失败: ${message}`,
          };
        }
        if (!mergedAudio) {
          const error = 'TTS 分片合成全部失败，无音频输出';
          void handleError(new Error(error), {
            module: 'services:voice:ttsProv',
            action: '分片合成全部失败',
          });
          return { success: false, error };
        }

        // 估算总时长（基于文本长度，非真实 PCM 时长）
        const estimatedDuration = chunkedSynthesizer.estimateDuration(
          chunks,
          options
        );

        const result: TTSSpeakResult = {
          success: true,
          audioData: mergedAudio,
          audioFormat: 'wav',
          audioDurationSec: estimatedDuration,
          voice: provider.getVoices().find((v) => v.id === options.voice),
        };

        // 写入缓存
        ttsCache.set(options, result, cacheProviderName);

        logger.info('TTS 分片合成完成', {
          totalChars,
          numChunks,
          audioSize: mergedAudio.length,
          failedChunks: failedChunks.length,
        });

        return result;
      }
    )();
  }

  /**
   * 流式合成（3.5/P1-5，G6 边合成边播）
   *
   * 长文本按语义边界分片，逐片合成并即时回调 onChunk，调用方可在每片完成后
   * 立即播放，感知延迟从"整段合成时长"降到"首片合成时长"（目标 ≤800ms）。
   *
   * 与 chunkedSpeak 的区别：
   *   - chunkedSpeak：并行合成全部分片 → 交叉淡化拼接 → 返回完整 PCM（等全部完成才可播放）
   *   - speakStreaming：串行合成（保证顺序）→ 每片完成即回调 onChunk（可即时播放）
   *
   * 单分片（text ≤ maxChunkSize）直接复用 speakInternal（含缓存）。
   * 打断：options.signal abort 时停止后续分片（3.7/P2-4 中断透传）。
   *
   * @param options 合成选项（可含 signal）
   * @param onChunk 每片合成完成的回调（index 从 0 开始，total 为总片数）
   * @param providerName 提供者名称
   */
  static async speakStreaming(
    options: TTSSpeakOptions,
    onChunk: (
      result: TTSSpeakResult,
      index: number,
      total: number
    ) => void | Promise<void>,
    providerName?: string
  ): Promise<TTSSpeakResult> {
    const provider = TTSRegistry.getProvider(providerName);
    if (!provider) {
      return {
        success: false,
        error: `TTS 提供者不可用: ${providerName || '默认'}`,
      };
    }

    if (options.signal?.aborted) {
      return { success: false, error: 'TTS 合成已被用户取消' };
    }

    const chunks = chunkedSynthesizer.splitText(options.text);
    const total = chunks.length;

    // 单片直接复用 speakInternal（含缓存与重试语义）
    if (total === 1) {
      const result = await TTSRegistry.speakInternal(options, providerName);
      if (result.success) {
        await onChunk(result, 0, 1);
      }
      return result;
    }

    logger.info('TTS 流式合成开始', {
      numChunks: total,
      totalChars: options.text.length,
      provider: provider.name,
    });

    let lastError: string | undefined;
    for (let i = 0; i < total; i++) {
      // 3.7/P2-4：取消后不再合成后续分片
      if (options.signal?.aborted) {
        return { success: false, error: 'TTS 合成已被用户取消' };
      }

      const chunkOptions: TTSSpeakOptions = { ...options, text: chunks[i] };
      const result = await TTSRegistry.speakInternal(
        chunkOptions,
        providerName
      );

      if (result.success) {
        await onChunk(result, i, total);
      } else {
        lastError = result.error || 'TTS 分片合成失败';
        logger.warn('TTS 流式分片合成失败', {
          index: i,
          error: lastError,
        });
        // 方案 5 容错：单分片失败不阻塞后续分片
      }
    }

    if (lastError) {
      return { success: false, error: lastError };
    }
    return { success: true };
  }

  /**
   * 配置 TTS 缓存
   */
  static configureCache(config: Partial<TTSCacheConfig>): void {
    ttsCache.configure(config);
  }

  /** 清空 TTS 音频缓存 */
  static clearCache(): void {
    ttsCache.clear();
  }

  /**
   * 获取缓存统计
   */
  static getCacheStats(): { size: number; hitRatio: number } {
    return ttsCache.getStats();
  }

  /**
   * 配置分片参数
   */
  static configureChunking(config: Partial<ChunkConfig>): void {
    if (
      config.maxChunkSize !== undefined &&
      (!Number.isInteger(config.maxChunkSize) || config.maxChunkSize <= 0)
    ) {
      throw new RangeError('maxChunkSize 必须为正整数');
    }
    if (
      config.maxConcurrency !== undefined &&
      (!Number.isInteger(config.maxConcurrency) || config.maxConcurrency <= 0)
    ) {
      throw new RangeError('maxConcurrency 必须为正整数');
    }
    if (
      config.crossFadeMs !== undefined &&
      (!Number.isFinite(config.crossFadeMs) || config.crossFadeMs < 0)
    ) {
      throw new RangeError('crossFadeMs 必须为非负数');
    }
    if (
      config.crossFadeMs !== undefined &&
      (!Number.isFinite(config.crossFadeMs) || config.crossFadeMs < 0)
    ) {
      throw new RangeError('crossFadeMs 必须为非负有限数');
    }
    Object.assign(chunkConfig, config);
    // #1943：同步到实际执行分片的合成器实例
    chunkedSynthesizer.configure(chunkConfig);
  }

  /**
   * 合成并保存到文件
   */
  static async save(
    options: TTSSpeakOptions & { filename: string },
    providerName?: string
  ): Promise<TTSSpeakResult> {
    const provider = TTSRegistry.getProvider(providerName);
    if (!provider) {
      const error = `TTSRegistry · 保存 Provider 不可用${providerName ? `: "${providerName}" 未注册` : '（无默认 Provider）'}`;
      void handleError(new Error(error), {
        module: 'services:voice:ttsProv',
        action: '保存 Provider 不可用',
        context: { providerName },
      });
      return { success: false, error };
    }

    const otel = getOTelTracing();
    return otel.wrap(
      {
        name: 'voice.registry.tts.save',
        attributes: {
          provider: provider.name,
          filename: options.filename,
          textLength: options.text.length,
        },
      },
      async () => {
        try {
          if (provider.save) {
            return await provider.save(options);
          }
          // Fallback: speak 后保存结果
          const result = await provider.speak(options);
          if (result.success && result.audioData) {
            const { writeFile } = await import('fs/promises');
            await writeFile(options.filename, result.audioData);
            return { ...result, filePath: options.filename };
          }
          return result;
        } catch (error) {
          void handleError(error, {
            module: 'services:voice:ttsRegistry',
            action: 'save',
            context: { provider: provider.name, filename: options.filename },
          });
          return {
            success: false,
            error: `TTS 保存失败: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
      }
    )();
  }

  /**
   * 停止所有提供者的语音输出
   */
  static stopAll(): void {
    for (const provider of TTSRegistry.providers.values()) {
      provider.stop?.();
    }
    // 停止时同步清空等待队列，避免活跃任务结束后继续合成后续排队任务
    ttsQueue.clear();
  }

  /**
   * 配置 TTS 优先级队列
   *
   * 启用队列后，speak() 请求会按优先级排队调度，避免并发合成过多。
   * 默认启用（enabled=true），默认串行处理（concurrency=1）。
   *
   * @param config 队列配置
   */
  static configureQueue(config: Partial<TTSQueueConfig>): void {
    ttsQueue.configure(config);
    logger.info('TTSRegistry · 队列配置已更新', {
      enabled: ttsQueue.getConfig().enabled,
      concurrency: ttsQueue.getConfig().concurrency,
    });
  }

  /**
   * 获取 TTS 队列统计
   */
  static getQueueStats(): ReturnType<typeof ttsQueue.getStats> {
    return ttsQueue.getStats();
  }

  /**
   * 清空 TTS 队列
   */
  static clearQueue(): void {
    ttsQueue.clear();
    logger.info('TTSRegistry · 队列已清空');
  }

  /**
   * 注册默认 TTS 提供者
   *
   * 注册 EdgeTTS（始终注册为默认），并可选注册额外提供者。
   * 额外提供者的自动检测由调用方（如 VoiceServiceBridge）负责，
   * 保持注册表与具体提供者解耦。
   *
   * @param extraProviders 额外注册的提供者列表
   * @returns 已注册的提供者名称列表
   */
  static registerDefaults(extraProviders?: TTSProvider[]): string[] {
    if (TTSRegistry.providers.size === 0) {
      TTSRegistry.register(new EdgeTTSProvider(), true);
    }

    if (extraProviders) {
      for (const provider of extraProviders) {
        if (!TTSRegistry.providers.has(provider.name)) {
          TTSRegistry.register(provider);
        }
      }
    }

    return TTSRegistry.getProviderNames();
  }

  /**
   * 清除所有注册的提供者
   */
  static clear(): void {
    TTSRegistry.providers.clear();
    TTSRegistry.defaultProviderName = '';
  }
}

// 默认注册 Edge TTS 提供者
TTSRegistry.register(new EdgeTTSProvider(), true);
