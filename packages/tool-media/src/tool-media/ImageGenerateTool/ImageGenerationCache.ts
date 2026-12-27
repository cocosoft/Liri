/**
 * ImageGenerationCache
 * 图像生成精确匹配缓存（基于归一化 prompt + 全部请求参数指纹的 SHA-256 hash）
 *
 * 缓存策略：
 *   - 精确匹配：sha256(归一化 prompt + 全部请求参数指纹) 完全一致才命中
 *   - Prompt 归一化：trim + 多空格压缩 + 小写 + 去除中文标点
 *   - TTL：默认 3600 秒（1 小时），可配置
 *   - 内存 LRU：最多 100 条，超出后淘汰最旧条目
 */

import { createHash } from 'crypto';
import type {
  ImageGenerationParams,
  ImageGenerationResult,
} from '@openliri/infra/utils/aiContract';
import type { GenerationCacheConfig } from './types';
import { createLogger, LogLevel } from '@openliri/infra/monitoring';

const logger = createLogger({
  level: LogLevel.DEBUG,
  module: 'tools:imageGenerate',
});

/** 缓存条目 */
interface CacheEntry {
  result: ImageGenerationResult;
  createdAt: number;
  ttlMs: number;
  /** 归一化 prompt（供 semanticMatch 比较） */
  normalizedPrompt: string;
  /** 非 prompt 参数指纹（model/size/aspectRatio/quality/style/format/negativePrompt/n） */
  paramsFingerprint: string;
}

const IMAGE_GENERATION_CACHE_MAX_ENTRIES = 100;
const IMAGE_GENERATION_CACHE_TTL_MS = 3600 * 1000;

export class ImageGenerationCache {
  private store = new Map<string, CacheEntry>();
  private config: GenerationCacheConfig;

  constructor(config: GenerationCacheConfig) {
    this.config = config;
  }

  /** 更新缓存配置 */
  updateConfig(config: GenerationCacheConfig): void {
    this.config = config;
    if (!config.enabled) {
      this.clear();
    }
  }

  /** 计算缓存身份（无碰撞 SHA-256 key + 归一化 prompt + 参数指纹） */
  private buildCacheIdentity(params: ImageGenerationParams): {
    key: string;
    normalizedPrompt: string;
    paramsFingerprint: string;
  } {
    const normalizedPrompt = this.normalizePrompt(params.prompt);
    const paramsFingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          negativePrompt: this.normalizePrompt(params.negativePrompt ?? ''),
          model: params.model ?? '',
          size: params.size ?? '1024x1024',
          aspectRatio: params.aspectRatio ?? '',
          quality: params.quality ?? '',
          style: params.style ?? '',
          format: params.format ?? '',
          n: params.n ?? 1,
        })
      )
      .digest('hex');
    const key = createHash('sha256')
      .update(`${normalizedPrompt}\u0000${paramsFingerprint}`)
      .digest('hex');
    return { key, normalizedPrompt, paramsFingerprint };
  }

  /** 计算缓存 key */
  private computeKey(params: ImageGenerationParams): string {
    return this.buildCacheIdentity(params).key;
  }

  /**
   * Prompt 归一化
   * trim + 多空格 → 单空格 + 小写 + 去除中文标点
   */
  private normalizePrompt(prompt: string): string {
    return prompt
      .trim()
      .replace(/\s+/g, ' ')
      .toLowerCase()
      .replace(/[，。！？、；：""''（）【】《》]/g, '');
  }

  /**
   * 获取缓存（支持精确匹配 + 语义近似匹配）
   */
  get(params: ImageGenerationParams): ImageGenerationResult | null {
    if (!this.config.enabled) return null;

    // 精确匹配
    const identity = this.buildCacheIdentity(params);
    const exactEntry = this.store.get(identity.key);
    if (exactEntry && !this.isExpired(exactEntry)) {
      this.touch(identity.key, exactEntry);
      logger.debug('ImageGenerationCache · 精确命中', {
        prompt: params.prompt.slice(0, 50),
      });
      return exactEntry.result;
    }

    // 语义近似匹配（P2-5: 如果开启 semanticMatch）：prompt 归一化等价且非 prompt 参数一致
    if (this.config.semanticMatch) {
      for (const [key, entry] of this.store.entries()) {
        if (this.isExpired(entry)) continue;
        if (
          entry.normalizedPrompt === identity.normalizedPrompt &&
          entry.paramsFingerprint === identity.paramsFingerprint
        ) {
          this.touch(key, entry);
          logger.debug('ImageGenerationCache · 语义近似命中', {
            prompt: params.prompt.slice(0, 50),
          });
          return entry.result;
        }
      }
    }

    logger.debug('ImageGenerationCache · 缓存未命中', {
      prompt: params.prompt.slice(0, 50),
    });
    return null;
  }

  /** 检查条目是否过期 */
  private isExpired(entry: CacheEntry): boolean {
    return Date.now() - entry.createdAt > entry.ttlMs;
  }

  /** 刷新条目为最近使用（Map 插入顺序即 LRU 顺序） */
  private touch(key: string, entry: CacheEntry): void {
    this.store.delete(key);
    this.store.set(key, entry);
  }

  /** 写入缓存 */
  set(params: ImageGenerationParams, result: ImageGenerationResult): void {
    if (!this.config.enabled) return;

    const identity = this.buildCacheIdentity(params);

    if (this.store.has(identity.key)) {
      // Issue #1367：覆盖已有 key 只更新自身位置，不淘汰无关条目
      this.store.delete(identity.key);
    } else if (this.store.size >= IMAGE_GENERATION_CACHE_MAX_ENTRIES) {
      // 淘汰最久未使用（Map 顺序最前）的条目
      const oldest = this.store.keys().next().value;
      if (oldest) {
        this.store.delete(oldest);
        logger.debug('ImageGenerationCache · LRU 淘汰最旧条目', {
          size: this.store.size,
        });
      }
    }

    this.store.set(identity.key, {
      result,
      createdAt: Date.now(),
      ttlMs: (this.config.ttlSeconds || 3600) * 1000,
      normalizedPrompt: identity.normalizedPrompt,
      paramsFingerprint: identity.paramsFingerprint,
    });

    logger.debug('ImageGenerationCache · 写入缓存', {
      prompt: params.prompt.slice(0, 50),
      cacheSize: this.store.size,
    });
  }

  /** 清空所有缓存 */
  clear(): void {
    const count = this.store.size;
    this.store.clear();
    logger.debug('ImageGenerationCache · 清空缓存', { cleared: count });
  }

  /** 获取缓存大小 */
  get size(): number {
    return this.store.size;
  }
}
