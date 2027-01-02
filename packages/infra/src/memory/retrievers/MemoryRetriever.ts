import type { Memory, MemorySearchDiagnostics } from '../types/Memory';
import { createMemoryMetadata } from '../types/MemoryMetadata';
import { MemoryScannerImpl } from '../scanners/MemoryScanner';
import fs from 'fs/promises';
import path from 'path';
import { getLogger } from '@openliri/infra/monitoring';
// D-146（2026-10-01）：embedding 管理器改经 core SPI（`infra -> app` 倒挂收口）
import { resolveAiAccess } from '@openliri/kernel/spi';
import { existsSync, readFileSync } from 'fs';
import { MemoryPrefetchQueue } from '../services/MemoryPrefetchQueue';
import { resolveDataDir, resolvePyappHome } from '@openliri/infra/environment';
import { handleError } from '@openliri/infra/error/handleError';
import {
  encodePayload,
  decodePayload,
} from '@openliri/infra/utils/MemoryFileEnvelope';
import { writeFileAtomic } from '@openliri/infra/utils/atomicFileWrite';

const logger = getLogger('memory:retriever');

/**
 * 余弦相似度计算
 */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * 生命周期过滤（issue #107）：记忆是否仍可被召回/注入。
 *
 * - 已弃用（`metadata.deprecatedBy` 非空）⇒ 不召回；
 * - 已过期（`metadata.expiresAt <= now`）⇒ 不召回。
 *
 * 缺省字段（无 expiresAt / 未弃用）视为有效，保持旧数据行为不变。
 */
export function isMemoryRecallable(
  memory: Pick<Memory, 'metadata'>,
  now: number = Date.now()
): boolean {
  if (memory.metadata?.deprecatedBy) return false;
  const expiresAt = memory.metadata?.expiresAt;
  if (expiresAt && new Date(expiresAt).getTime() <= now) return false;
  return true;
}

/** GitHub #729：索引日期严格解析（必填非法回退，可选非法忽略） */
function parseIndexDate(value: unknown, fallback: Date): Date {
  if (!value) return fallback;
  const parsed = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
}

function parseIndexOptionalDate(value: unknown): Date | undefined {
  if (!value) return undefined;
  const parsed = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

/**
 * MMR（最大边界相关）多样化配置
 * 在搜索结果中平衡相关性与多样性
 */
export interface MMRConfig {
  enabled: boolean;
  lambda: number; // 0.0=纯多样性, 1.0=纯相关性
}

/**
 * 时序衰减配置
 * 使用半衰期模型对记忆进行时间衰减
 */
export interface TemporalDecayConfig {
  enabled: boolean;
  halfLifeDays: number; // 半衰期天数
  minScore: number; // 最低保留分数
}

/**
 * 记忆搜索配置
 * 控制记忆检索行为与搜索参数
 */
export interface MemorySearchConfig {
  sources: Array<'memory' | 'sessions'>;
  query: {
    maxResults: number;
    minScore: number;
    hybrid?: {
      enabled: boolean;
      vectorWeight: number;
      textWeight: number;
    };
    mmr?: MMRConfig;
    temporalDecay?: TemporalDecayConfig;
    /**
     * 按记忆类型（`metadata.type`）的 top-K 配额（P1-1，2026-11-25）。
     * 缺省 / 空对象 ⇒ 不限（零行为变更）；达到配额的条目被跳过（不回收补位）。
     */
    typeQuota?: Record<string, number>;
  };
  cache: {
    enabled: boolean;
    maxEntries: number;
  };
}

export const MEMORY_SEARCH_DEFAULTS: MemorySearchConfig = {
  sources: ['memory'],
  query: {
    maxResults: 6,
    minScore: 0.35,
    hybrid: {
      enabled: true,
      vectorWeight: 0.5,
      textWeight: 0.5,
    },
    mmr: {
      enabled: false,
      lambda: 0.5,
    },
    temporalDecay: {
      enabled: false,
      halfLifeDays: 30,
      minScore: 0.1,
    },
  },
  cache: {
    enabled: true,
    maxEntries: 1000,
  },
};

/**
 * 从用户设置加载记忆搜索配置
 * 优先级：settings.json.memory.search > MEMORY_SEARCH_DEFAULTS
 */
export function loadMemorySearchConfig(): MemorySearchConfig {
  const settingsPath = path.join(resolvePyappHome(), 'settings.json');

  try {
    if (!existsSync(settingsPath)) {
      return MEMORY_SEARCH_DEFAULTS;
    }
    const content = readFileSync(settingsPath, 'utf-8');
    const settings = JSON.parse(content);
    const searchConfig = settings?.memory?.search;
    if (!searchConfig) {
      return MEMORY_SEARCH_DEFAULTS;
    }
    return {
      ...MEMORY_SEARCH_DEFAULTS,
      ...searchConfig,
      query: {
        ...MEMORY_SEARCH_DEFAULTS.query,
        ...(searchConfig.query || {}),
        hybrid: {
          ...MEMORY_SEARCH_DEFAULTS.query.hybrid!,
          ...(searchConfig.query?.hybrid || {}),
        },
        mmr: {
          ...MEMORY_SEARCH_DEFAULTS.query.mmr!,
          ...(searchConfig.query?.mmr || {}),
        },
        temporalDecay: {
          ...MEMORY_SEARCH_DEFAULTS.query.temporalDecay!,
          ...(searchConfig.query?.temporalDecay || {}),
        },
      },
      cache: {
        ...MEMORY_SEARCH_DEFAULTS.cache,
        ...(searchConfig.cache || {}),
      },
    };
  } catch {
    // @ignore-catch — 搜索配置解析失败时回退默认值
    return MEMORY_SEARCH_DEFAULTS;
  }
}

/**
 * 向量持久化端口（P1-1，2026-11-25）。
 *
 * 复用 `MemoryStoreImpl` 既有 SQLite `memory_vectors` 能力（`loadVectorIndex` /
 * `saveMemoryVector` / `deleteMemoryVector` 早已实现但零消费者）。检索器只依赖这个
 * 窄端口 ⇒ 单测可注入桩，且不必让检索器直接持有存储实例。
 */
export interface MemoryVectorPersistencePort {
  loadVectorIndex(): Promise<
    Record<
      string,
      {
        vector: number[];
        model: string;
        timestamp: string;
        model_version?: string;
      }
    >
  >;
  saveMemoryVector(
    memoryId: string,
    vector: number[],
    model: string,
    modelVersion?: string
  ): Promise<void>;
  deleteMemoryVector(memoryId: string): Promise<void>;
}

/**
 * 相似搜索结果
 */
export interface SimilarMemoryResult {
  memory: Memory;
  similarity: number; // 0-1 余弦相似度
}

/**
 * 记忆检索器接口
 */
export interface MemoryRetriever {
  retrieve(query: string, limit?: number): Promise<Memory[]>;

  retrieveByType(type: string, limit?: number): Promise<Memory[]>;

  scanMemoryDirectory(): Promise<void>;

  buildMemoryIndex(): Promise<void>;

  searchMemories(pattern: string): Promise<Memory[]>;

  updateIndex(memory: Memory): void;

  removeFromIndex(memoryId: string): void;

  saveIndex(): Promise<void>;

  loadIndex(): Promise<void>;

  retrieveBySimilarity(
    query: string,
    limit?: number,
    threshold?: number
  ): Promise<SimilarMemoryResult[]>;

  hybridSearch(query: string, limit?: number): Promise<Memory[]>;

  /** #2803：最近一次 hybridSearch 的降级诊断（可选） */
  getLastSearchDiagnostics?(): MemorySearchDiagnostics;
}

/**
 * 记忆索引项
 */
interface MemoryIndexItem {
  id: string;
  name: string;
  description: string;
  content: string;
  type: string;
  tags: string[];
  priority: number;
  expiresAt?: Date;
  author?: string;
  source?: string;
  // GitHub #161：完整保留 MemoryMetadata 字段，避免检索结果相对 getMemory() 降级
  importance?: number;
  isPinned?: boolean;
  accessLevel?: Memory['metadata']['accessLevel'];
  encrypted?: boolean;
  sessionId?: string;
  schemaVersion?: number;
  dreamProcessedAt?: number | null;
  dreamSource?: Memory['metadata']['dreamSource'];
  dreamRefined?: boolean;
  deprecatedBy?: string;
  deprecatedAt?: number;
  supersedes?: string;
  verifiedAt?: Date;
  accessCount?: number;
  ruleNote?: Memory['metadata']['ruleNote'];
  createdAt: Date;
  updatedAt: Date;
  // 预计算的索引数据
  nameTokens: string[];
  contentTokens: string[];
  tagTokens: string[];
}

/**
 * 记忆检索器实现
 */
export class MemoryRetrieverImpl implements MemoryRetriever {
  /**
   * 记忆目录路径
   */
  private memoryDir: string;

  /**
   * 索引文件路径
   */
  private indexFilePath: string;

  /**
   * 索引保存队列（实例内串行化，避免并发 rename 覆盖，见 `saveIndex()`）
   */
  private indexSaveChain: Promise<void> = Promise.resolve();

  /**
   * 记忆扫描器
   */
  private scanner: MemoryScannerImpl;

  /**
   * 记忆索引
   */
  private memoryIndex: Map<string, MemoryIndexItem>;

  /**
   * 索引变更代次（issue #86）：`updateIndex` / `removeFromIndex` 等内存变更会自增。
   * 异步 `loadIndex()` 完成时若代次已变化，只合并未冲突条目，避免覆盖在途更新。
   */
  private indexMutationGeneration: number = 0;

  /**
   * 全量重建代次（issue #86）：加载期间若发生 `buildMemoryIndex`，内存索引已按
   * 最新磁盘状态重建，旧索引文件快照整体作废，不再合并。
   */
  private indexRebuildGeneration: number = 0;

  /**
   * 索引加载期间被移除的 id（issue #86）：加载完成合并时跳过，避免复活已删除条目。
   */
  private removedIndexIdsDuringLoad: Set<string> = new Set();

  /**
   * 在途索引加载数（用于判断 `removeFromIndex` 是否需要记录 removal）。
   */
  private indexLoadsInFlight: number = 0;

  /**
   * 进行中的 `loadIndex()` Promise（并发调用共享同一次加载，issue #86）。
   */
  private indexLoadPromise: Promise<void> | null = null;

  /**
   * 最近一次加载/保存的 `memory-index.json` 签名（mtimeMs:size）。
   * GitHub #177：跨进程（主应用 / MCP / CLI）写入后，检索入口据此刷新索引。
   */
  private lastIndexFileStamp: string | null = null;

  /**
   * 索引是否已加载
   */
  private indexLoaded: boolean = false;

  /**
   * 向量缓存
   */
  private vectorCache: Map<string, { vector: number[]; model: string }> =
    new Map();

  /**
   * 搜索配置
   */
  private searchConfig: MemorySearchConfig;

  /** #2803：最近一次混合检索的降级诊断 */
  private lastSearchDiagnostics: MemorySearchDiagnostics = {
    degraded: false,
    mode: 'standard',
    reasons: [],
  };

  getLastSearchDiagnostics(): MemorySearchDiagnostics {
    return {
      ...this.lastSearchDiagnostics,
      reasons: [...this.lastSearchDiagnostics.reasons],
    };
  }

  /**
   * 预取队列
   */
  private prefetchQueue?: MemoryPrefetchQueue;

  /**
   * 向量持久化端口（P1-1）：缺省 ⇒ 向量仅留在进程内（旧行为）
   */
  private readonly vectorPersistence?: MemoryVectorPersistencePort;

  /** 向量恢复的在途/已完成 Promise（保证"等它加载完"的调用方真能等到） */
  private vectorsLoadPromise: Promise<void> | null = null;

  /**
   * 构造函数
   * @param memoryDir 记忆目录路径
   * @param searchConfig 可选的搜索配置（默认使用 MEMORY_SEARCH_DEFAULTS）
   * @param vectorPersistence 可选的向量持久化端口（缺省 ⇒ 不落库，零行为变更）
   */
  constructor(
    memoryDir: string = path.join(resolveDataDir(), 'memory'),
    searchConfig?: MemorySearchConfig,
    vectorPersistence?: MemoryVectorPersistencePort
  ) {
    this.memoryDir = memoryDir;
    this.indexFilePath = path.join(memoryDir, 'memory-index.json');
    this.scanner = new MemoryScannerImpl();
    this.memoryIndex = new Map();
    this.searchConfig = searchConfig ?? loadMemorySearchConfig();
    this.vectorPersistence = vectorPersistence;

    // 尝试加载索引
    this.loadIndex().catch(() => {
      // 加载失败时不做处理，后续会重新构建
    });

    // P1-1：异步恢复向量（失败只记日志，检索回落到"按需重算"）
    void this.loadPersistedVectors();
  }

  /**
   * 从持久层恢复向量缓存（幂等；P1-1，2026-11-25）。
   *
   * 只填充**缓存未命中**的条目：进程内已算出的向量优先（避免旧模型向量覆盖新结果）。
   * 模型是否匹配由使用侧判定（`cached.model === currentModel`）⇒ 模型切换后自动重算。
   */
  loadPersistedVectors(): Promise<void> {
    if (!this.vectorPersistence) return Promise.resolve();
    if (!this.vectorsLoadPromise) {
      this.vectorsLoadPromise = this.doLoadPersistedVectors();
    }
    return this.vectorsLoadPromise;
  }

  private async doLoadPersistedVectors(): Promise<void> {
    try {
      const persisted = await this.vectorPersistence!.loadVectorIndex();
      let loaded = 0;
      for (const [id, entry] of Object.entries(persisted)) {
        if (this.vectorCache.has(id)) continue;
        this.vectorCache.set(id, { vector: entry.vector, model: entry.model });
        loaded += 1;
      }
      if (loaded > 0) {
        logger.info('记忆向量已从 SQLite 恢复', { loaded });
      }
    } catch (error) {
      // 失败不阻断检索：后续命中路径会按需重算并重新写库
      await handleError(error, {
        module: 'memory:retriever',
        action: 'load_persisted_vectors',
      });
    }
  }

  /** 当前进程内向量缓存条数（观测用） */
  getVectorCacheSize(): number {
    return this.vectorCache.size;
  }

  /**
   * 把新算出的向量写回持久层（fire-and-forget；失败不影响检索）。
   */
  private persistVector(
    memoryId: string,
    vector: number[],
    model: string
  ): void {
    if (!this.vectorPersistence) return;
    this.vectorPersistence
      .saveMemoryVector(memoryId, vector, model)
      .catch((error: unknown) => {
        logger.warn('记忆向量落库失败（不影响检索）', {
          memoryId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }

  /**
   * 更新搜索配置（运行时修改）
   */
  setSearchConfig(config: Partial<MemorySearchConfig>): void {
    this.searchConfig = {
      ...this.searchConfig,
      ...config,
      query: {
        ...this.searchConfig.query,
        ...(config.query || {}),
        hybrid: {
          ...this.searchConfig.query.hybrid!,
          ...(config.query?.hybrid || {}),
        },
        mmr: {
          ...this.searchConfig.query.mmr!,
          ...(config.query?.mmr || {}),
        },
        temporalDecay: {
          ...this.searchConfig.query.temporalDecay!,
          ...(config.query?.temporalDecay || {}),
        },
      },
      cache: {
        ...this.searchConfig.cache,
        ...(config.cache || {}),
      },
    };
  }

  // ──── 预取逻辑 ────

  /**
   * 启用异步预取
   * 启动后台预取队列，自动缓存未命中向量
   */
  enablePrefetch(
    config?: Partial<
      import('../services/MemoryPrefetchQueue').PrefetchQueueConfig
    >
  ): void {
    if (this.prefetchQueue) {
      this.prefetchQueue.stop();
    }
    this.prefetchQueue = new MemoryPrefetchQueue(config);
    this.prefetchQueue.start();
  }

  /**
   * 禁用异步预取
   */
  disablePrefetch(): void {
    if (this.prefetchQueue) {
      this.prefetchQueue.stop();
      this.prefetchQueue.clear();
      this.prefetchQueue = undefined;
    }
  }

  /**
   * 触发全量向量预取
   * 为所有未缓存的记忆生成向量嵌入
   */
  async prefetchVectorsForAll(): Promise<void> {
    if (!this.prefetchQueue) return;

    const items = Array.from(this.memoryIndex.values());
    const executor = (id: string) => this.prefetchVectorForItem(id);
    const batch = items
      .filter((item) => !this.vectorCache.has(item.id))
      .map((item) => ({
        id: item.id,
        priority: item.priority,
      }));

    this.prefetchQueue.enqueueBatch(batch, executor);
  }

  /**
   * D-146（2026-10-01）：embedding 端口（经 core SPI 解析；未注册时返回 `null` ⇒ 调用方降级）
   */
  private get embedPort(): {
    embedOne(text: string): Promise<number[]>;
  } | null {
    return resolveAiAccess().getEmbeddingManager() as {
      embedOne(text: string): Promise<number[]>;
    } | null;
  }

  /**
   * 从全局嵌入管理器中读取当前使用的模型名
   */
  private async getEmbeddingModelName(): Promise<string> {
    try {
      const em = resolveAiAccess().getEmbeddingManager() as {
        getProvider(): Promise<{ modelName: string }>;
      } | null;
      if (!em) return 'unknown';
      const provider = await em.getProvider();
      return provider.modelName;
    } catch (err) {
      // KB-EMB-MODEL-LOG（2026-08-29）：模型名获取失败静默 'unknown' 写入索引元数据
      // → 后续排查看不到真实模型名
      logger.warn('获取嵌入模型名失败，索引将标记为 unknown', {
        error: err instanceof Error ? err.message : String(err),
      });
      return 'unknown';
    }
  }

  /**
   * 为单个记忆项预取向量
   */
  private async prefetchVectorForItem(itemId: string): Promise<void> {
    if (this.vectorCache.has(itemId)) return;

    const item = this.memoryIndex.get(itemId);
    if (!item) return;

    const textToEmbed =
      `${item.name} ${item.description} ${item.content}`.substring(0, 8000);
    const em = resolveAiAccess().getEmbeddingManager() as {
      embedOne(text: string): Promise<ArrayLike<number>>;
    } | null;
    if (!em) return;
    const emb = await em.embedOne(textToEmbed);
    const vector = Array.from(emb);
    const model = await this.getEmbeddingModelName();
    this.vectorCache.set(itemId, { vector, model });
    // P1-1（2026-11-25）：写回持久层 —— 重启后无需重算
    if (vector.length > 0) this.persistVector(itemId, vector, model);
  }

  /**
   * 余弦相似度计算
   */
  private cosineSimilarity(a: number[], b: number[]): number {
    if (a.length !== b.length) return 0;
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i];
      normA += a[i] * a[i];
      normB += b[i] * b[i];
    }
    if (normA === 0 || normB === 0) return 0;
    return dot / (Math.sqrt(normA) * Math.sqrt(normB));
  }

  /**
   * 应用时序衰减（半衰期模型）
   * score_adj = score * 2^(-age / halfLifeDays)
   * @param results 相似搜索结果
   * @param config 时序衰减配置
   */
  static applyTemporalDecay(
    results: SimilarMemoryResult[],
    config: TemporalDecayConfig
  ): void {
    if (!config.enabled || results.length === 0) return;

    const now = Date.now();
    for (const result of results) {
      const updatedAt = result.memory.updatedAt ?? result.memory.createdAt;
      const ageMs = now - updatedAt.getTime();
      const ageDays = ageMs / (1000 * 60 * 60 * 24);
      const decayFactor = Math.pow(2, -ageDays / config.halfLifeDays);
      const adjustedScore = result.similarity * decayFactor;
      result.similarity = Math.max(adjustedScore, config.minScore);
    }
  }

  /**
   * 应用 MMR（最大边界相关）多样化重排序
   * 平衡相关性与多样性，防止结果过于相似
   * MMR = λ * Sim(q, d_i) - (1-λ) * max_{j∈S} Sim(d_i, d_j)
   * @param results 候选结果列表
   * @param queryEmbedding 查询向量
   * @param lambda MMR λ 参数（0=纯多样性, 1=纯相关性）
   * @param limit 返回数量
   * @returns MMR 重排序后的结果
   */
  static async applyMMR(
    results: SimilarMemoryResult[],
    queryEmbedding: number[],
    lambda: number,
    limit: number
  ): Promise<SimilarMemoryResult[]> {
    // issue #104：lambda=0（纯多样性）是合法值，不能因 falsy 跳过；
    // 仅在无需重排或 lambda 非法（非有限数）时原样返回。
    if (limit <= 0) return [];
    if (results.length <= limit || !Number.isFinite(lambda)) return results;

    const selected: SimilarMemoryResult[] = [];
    const candidateIndices = new Set(results.keys());

    let chosenIdx = 0;
    let bestScore = -1;
    for (let i = 0; i < results.length; i++) {
      const sim = results[i].similarity;
      if (sim > bestScore) {
        bestScore = sim;
        chosenIdx = i;
      }
    }
    selected.push(results[chosenIdx]);
    candidateIndices.delete(chosenIdx);

    // D-146（2026-10-01）：static 方法内取 embedding 端口（经 core SPI）
    const em = resolveAiAccess().getEmbeddingManager() as {
      embedOne(text: string): Promise<number[]>;
    } | null;

    // issue #104：单次 MMR 内按记忆 id 缓存 embedding，避免 `候选 × 已选`
    // 反复 `embedOne` 造成的大量重复调用。
    const embeddingCache = new Map<string, Promise<number[]>>();
    const embedMemory = (memory: Memory): Promise<number[]> => {
      const cached = embeddingCache.get(memory.id);
      if (cached) return cached;
      const pending = (async () => {
        if (!em) return [];
        const text = `${memory.content} ${memory.metadata.name}`;
        try {
          return (await em.embedOne(text)) ?? [];
        } catch (err) {
          logger.warn('MMR 单条嵌入失败，降级为空向量', {
            memoryId: memory.id,
            error: err instanceof Error ? err.message : String(err),
          });
          return [];
        }
      })();
      embeddingCache.set(memory.id, pending);
      return pending;
    };

    while (selected.length < limit && candidateIndices.size > 0) {
      let bestCandidateIdx = -1;
      let bestMMRScore = -Infinity;

      for (const i of candidateIndices) {
        const relevanceScore = results[i].similarity;
        const candidateEmb = await embedMemory(results[i].memory);
        let maxSimilarity = 0;

        for (const sel of selected) {
          const selectedEmb = await embedMemory(sel.memory);
          const sim = cosineSimilarity(candidateEmb, selectedEmb);
          if (sim > maxSimilarity) maxSimilarity = sim;
        }

        const mmrScore = lambda * relevanceScore - (1 - lambda) * maxSimilarity;

        if (mmrScore > bestMMRScore) {
          bestMMRScore = mmrScore;
          bestCandidateIdx = i;
        }
      }

      if (bestCandidateIdx === -1) break;
      selected.push(results[bestCandidateIdx]);
      candidateIndices.delete(bestCandidateIdx);
    }

    return selected;
  }

  /**
   * 从索引项构建 Memory 对象
   */
  private indexItemToMemory(item: MemoryIndexItem): Memory {
    return {
      id: item.id,
      content: item.content,
      metadata: createMemoryMetadata({
        name: item.name,
        description: item.description,
        type: item.type,
        tags: item.tags,
        priority: item.priority,
        expiresAt: item.expiresAt,
        author: item.author,
        source: item.source,
        importance: item.importance,
        isPinned: item.isPinned,
        accessLevel: item.accessLevel,
        encrypted: item.encrypted,
        sessionId: item.sessionId,
        schemaVersion: item.schemaVersion,
        dreamProcessedAt: item.dreamProcessedAt,
        dreamSource: item.dreamSource,
        dreamRefined: item.dreamRefined,
        deprecatedBy: item.deprecatedBy,
        deprecatedAt: item.deprecatedAt,
        supersedes: item.supersedes,
        verifiedAt: item.verifiedAt,
        accessCount: item.accessCount,
        ruleNote: item.ruleNote,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      }),
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    };
  }

  /**
   * 索引项是否仍可被召回（生命周期过滤，issue #107）。
   */
  private static isIndexItemRecallable(
    item: MemoryIndexItem,
    now: number = Date.now()
  ): boolean {
    if (item.deprecatedBy) return false;
    if (item.expiresAt && item.expiresAt.getTime() <= now) return false;
    return true;
  }

  /**
   * 扫描记忆目录
   */
  async scanMemoryDirectory(): Promise<void> {
    const memories = await this.scanner.scan(this.memoryDir);
    // issue #86：扫描为 0 时，若当前索引非空或索引仍在从磁盘加载，不要清空 /
    // 覆盖既有索引（防止目录布局失配 / 启动时序把历史索引覆盖成空）。
    if (
      memories.length === 0 &&
      (this.memoryIndex.size > 0 || this.indexLoadPromise !== null)
    ) {
      logger.warn(
        '记忆扫描未发现任何记忆文件，保留现有索引（避免布局失配清空）',
        { memoryDir: this.memoryDir, indexed: this.memoryIndex.size }
      );
      return;
    }
    // issue #107：过期 / 已弃用的记忆不进入检索索引。
    this.buildMemoryIndexFromMemories(
      memories.filter((memory) => isMemoryRecallable(memory))
    );
    await this.saveIndex();
  }

  /**
   * 构建记忆索引
   */
  async buildMemoryIndex(): Promise<void> {
    await this.scanMemoryDirectory();
  }

  /**
   * 从目录强制重建索引（允许空结果清空，GitHub #191）。
   * 供团队记忆目录等“文件由外部同步直接增删、无索引文件更新”的场景使用。
   */
  async rebuildFromDisk(): Promise<void> {
    const memories = await this.scanner.scan(this.memoryDir);
    this.buildMemoryIndexFromMemories(
      memories.filter((memory) => isMemoryRecallable(memory))
    );
    await this.saveIndex();
  }

  /**
   * 从记忆列表构建索引
   * @param memories 记忆列表
   */
  private buildMemoryIndexFromMemories(memories: Memory[]): void {
    // 重建也是一次索引变更：防止在途的 loadIndex 完成后覆盖本次重建结果。
    this.indexMutationGeneration += 1;
    this.indexRebuildGeneration += 1;
    this.memoryIndex.clear();

    for (const memory of memories) {
      this.updateIndex(memory);
    }

    this.indexLoaded = true;
  }

  /**
   * 增量更新索引
   * @param memory 记忆对象
   */
  updateIndex(memory: Memory): void {
    const indexItem: MemoryIndexItem = {
      id: memory.id,
      name: memory.metadata.name,
      description: memory.metadata.description,
      content: memory.content,
      type: memory.metadata.type,
      tags: memory.metadata.tags || [],
      priority: memory.metadata.priority || 0,
      expiresAt: memory.metadata.expiresAt,
      author: memory.metadata.author,
      source: memory.metadata.source,
      importance: memory.metadata.importance,
      isPinned: memory.metadata.isPinned,
      accessLevel: memory.metadata.accessLevel,
      encrypted: memory.metadata.encrypted,
      sessionId: memory.metadata.sessionId,
      schemaVersion: memory.metadata.schemaVersion,
      dreamProcessedAt: memory.metadata.dreamProcessedAt,
      dreamSource: memory.metadata.dreamSource,
      dreamRefined: memory.metadata.dreamRefined,
      deprecatedBy: memory.metadata.deprecatedBy,
      deprecatedAt: memory.metadata.deprecatedAt,
      supersedes: memory.metadata.supersedes,
      verifiedAt: memory.metadata.verifiedAt,
      accessCount: memory.metadata.accessCount,
      ruleNote: memory.metadata.ruleNote,
      createdAt: memory.createdAt,
      updatedAt: memory.updatedAt,
      nameTokens: this.tokenize(memory.metadata.name),
      contentTokens: this.tokenize(memory.content),
      tagTokens: memory.metadata.tags
        ? memory.metadata.tags.flatMap((tag) => this.tokenize(tag))
        : [],
    };

    this.memoryIndex.set(memory.id, indexItem);
    this.indexMutationGeneration += 1;
  }

  /**
   * 从索引中移除记忆
   * @param memoryId 记忆ID
   */
  removeFromIndex(memoryId: string): void {
    this.memoryIndex.delete(memoryId);
    this.indexMutationGeneration += 1;
    // 加载在途 ⇒ 记录移除，加载完成合并时不得把该 id 从旧索引文件复活
    if (this.indexLoadsInFlight > 0) {
      this.removedIndexIdsDuringLoad.add(memoryId);
    }
    // P1-1（2026-11-25）：同步清掉进程内向量与持久层行 —— 否则删除/归档后，
    // 旧向量会在重启时被恢复（同 id 重建时会命中过期向量）。
    this.vectorCache.delete(memoryId);
    if (this.vectorPersistence) {
      this.vectorPersistence
        .deleteMemoryVector(memoryId)
        .catch((error: unknown) => {
          logger.warn('记忆向量删除失败（不影响主流程）', {
            memoryId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
    }
  }

  /**
   * CJK 字符正则（汉字范围）
   */
  private static readonly CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/;

  /**
   * 判断是否为纯 ASCII 字符（字母/数字）
   */
  private static readonly ASCII_ALPHA_RE = /^[a-zA-Z0-9]+$/;

  /**
   * 分词
   * ASCII 部分沿用原有空格拆分；CJK 字符按单字+双字拆分，零依赖
   * @param text 文本
   * @returns 分词结果
   */
  private tokenize(text: string | undefined | null): string[] {
    if (!text) return [];

    const tokens: string[] = [];
    const lowerText = text.toLowerCase();

    // 1) ASCII 词：保留字母数字，过滤非 ASCII 符号
    const asciiTokens = lowerText
      .replace(/[^\x20-\x7e]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length > 0);
    // ASCII 单字母（a/i 等）视为噪声过滤，但保留数字和双字母以上
    for (const t of asciiTokens) {
      if (t.length === 1 && !/^[0-9]$/.test(t)) continue;
      if (t.length > 1 || /^[0-9]$/.test(t)) tokens.push(t);
    }

    // 2) CJK 拆分：提取所有中文字符
    const cjkChars = [...lowerText].filter((ch) =>
      MemoryRetrieverImpl.CJK_RE.test(ch)
    );
    if (cjkChars.length > 0) {
      // 单字（unigram）—— 每个汉字都有独立语义
      tokens.push(...cjkChars);
      // 双字（bigram）
      for (let i = 0; i < cjkChars.length - 1; i++) {
        tokens.push(cjkChars[i] + cjkChars[i + 1]);
      }
    }

    return [...new Set(tokens)];
  }

  /**
   * 获取词干
   * CJK 字符不适用词干提取，直接返回原词
   * @param word 单词
   * @returns 词干
   */
  private getStem(word: string): string {
    // CJK 字符跳过词干提取
    if (MemoryRetrieverImpl.CJK_RE.test(word)) return word;
    // 简单的词干提取算法
    if (word.endsWith('ing')) return word.slice(0, -3);
    if (word.endsWith('ed')) return word.slice(0, -2);
    if (word.endsWith('s')) return word.slice(0, -1);
    if (word.endsWith('ly')) return word.slice(0, -2);
    return word;
  }

  /**
   * 计算记忆与查询的相关性得分
   * @param memory 记忆索引项
   * @param query 查询字符串
   * @returns 相关性得分
   */
  private calculateRelevanceScore(
    memory: MemoryIndexItem,
    query: string
  ): number {
    let score = 0;
    const queryLower = query.toLowerCase();
    const queryTokens = this.tokenize(query);

    // 检查名称
    const nameScore = this.calculateTokenScore(memory.nameTokens, queryTokens);
    score += nameScore * 3; // 名称权重最高

    // 检查描述
    const descriptionScore = this.calculateTokenScore(
      this.tokenize(memory.description),
      queryTokens
    );
    score += descriptionScore * 2;

    // 检查内容
    const contentScore = this.calculateTokenScore(
      memory.contentTokens,
      queryTokens
    );
    score += contentScore * 1;

    // 检查标签
    const tagScore = this.calculateTokenScore(memory.tagTokens, queryTokens);
    score += tagScore * 2.5;

    // 检查类型
    const typeScore = this.calculateTokenScore(
      this.tokenize(memory.type),
      queryTokens
    );
    score += typeScore * 1.5;

    // 时间衰减因子
    const now = new Date();
    const ageInDays =
      (now.getTime() - memory.updatedAt.getTime()) / (1000 * 60 * 60 * 24);
    const timeFactor = Math.max(0.1, 1 - ageInDays / 30); // 30天后衰减到10%

    // 长度因子（优先选择较短的记忆）
    const lengthFactor = Math.max(0.5, 1 - memory.content.length / 5000);

    return score * timeFactor * lengthFactor;
  }

  /**
   * 计算 token 匹配得分
   * @param memoryTokens 记忆 tokens
   * @param queryTokens 查询 tokens
   * @returns 得分
   */
  private calculateTokenScore(
    memoryTokens: string[],
    queryTokens: string[]
  ): number {
    if (queryTokens.length === 0) return 0;

    let matchedTokens = 0;
    const memoryTokenSet = new Set(memoryTokens);

    for (const token of queryTokens) {
      // 精确匹配
      if (memoryTokenSet.has(token)) {
        matchedTokens++;
      } else {
        // 词干匹配
        const stem = this.getStem(token);
        const memoryStems = new Set(memoryTokens.map((t) => this.getStem(t)));
        if (memoryStems.has(stem)) {
          matchedTokens += 0.7; // 词干匹配得分稍低
        }
      }
    }

    return matchedTokens / queryTokens.length;
  }

  /**
   * 检索相关记忆
   * @param query 查询字符串
   * @param limit 返回数量限制
   * @returns 相关记忆列表
   */
  async retrieve(query: string, limit?: number): Promise<Memory[]> {
    await this.refreshIndexIfChanged();
    if (this.memoryIndex.size === 0 && !this.indexLoaded) {
      await this.scanMemoryDirectory();
    }

    const resultLimit = limit ?? this.searchConfig.query.maxResults;
    const minScore = this.searchConfig.query.minScore;
    const scoredMemories: { memory: MemoryIndexItem; score: number }[] = [];

    for (const memory of this.memoryIndex.values()) {
      if (!MemoryRetrieverImpl.isIndexItemRecallable(memory)) continue;
      const score = this.calculateRelevanceScore(memory, query);
      if (score > minScore) {
        scoredMemories.push({ memory, score });
      }
    }

    scoredMemories.sort((a, b) => b.score - a.score);

    const topMemories = scoredMemories.slice(0, resultLimit);

    return topMemories.map(({ memory }) => this.indexItemToMemory(memory));
  }

  /**
   * 按类型检索记忆
   * @param type 记忆类型
   * @param limit 返回数量限制
   * @returns 指定类型的记忆列表
   */
  async retrieveByType(type: string, limit: number = 10): Promise<Memory[]> {
    await this.refreshIndexIfChanged();
    if (this.memoryIndex.size === 0 && !this.indexLoaded) {
      await this.scanMemoryDirectory();
    }

    const typedMemories: Memory[] = [];

    for (const memory of this.memoryIndex.values()) {
      if (
        memory.type === type &&
        MemoryRetrieverImpl.isIndexItemRecallable(memory)
      ) {
        typedMemories.push(this.indexItemToMemory(memory));
      }
    }

    typedMemories.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());

    return typedMemories.slice(0, limit);
  }

  /**
   * 搜索记忆
   * @param pattern 搜索模式
   * @returns 匹配的记忆列表
   */
  async searchMemories(pattern: string): Promise<Memory[]> {
    await this.refreshIndexIfChanged();
    // 如果索引为空，先扫描目录
    if (this.memoryIndex.size === 0 && !this.indexLoaded) {
      await this.scanMemoryDirectory();
    }

    let regex: RegExp;
    try {
      regex = new RegExp(pattern, 'i');
    } catch {
      // @ignore-catch — 非法正则回退字面匹配（GitHub #464）
      // GitHub #464：非法正则回退字面匹配，公共检索 API 不因用户输入崩溃
      const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      regex = new RegExp(escaped, 'i');
    }
    const matchingMemories: Memory[] = [];

    for (const memory of this.memoryIndex.values()) {
      if (!MemoryRetrieverImpl.isIndexItemRecallable(memory)) continue;
      if (
        regex.test(memory.name) ||
        regex.test(memory.description) ||
        regex.test(memory.content) ||
        memory.tags.some((tag) => regex.test(tag))
      ) {
        matchingMemories.push(this.indexItemToMemory(memory));
      }
    }

    return matchingMemories;
  }

  /**
   * 保存索引到文件
   *
   * 2026-10-31 修（真机 `app.log` 实证 `[save_index] ENOENT …` 同秒 3 条）：
   * `MemoryManager` 有 10 处 `await retriever.saveIndex()`，并发工具调用会让它们
   * **同时**进入本方法；旧实现用固定临时名 `memory-index.json.tmp` 做「写→rename」，
   * 后到者 rename 时 tmp 已被先到者消费 ⇒ ENOENT。现改为：
   * ① 落盘走共享原语 `writeFileAtomic`（唯一临时名 + Windows rename 瞬时错误重试）；
   * ② 实例内**排队写**——避免并发整份快照互相覆盖（串行也更省 IO）。
   */
  async saveIndex(): Promise<void> {
    const run = this.indexSaveChain.then(() => this.writeIndexFile());
    // 不让一次失败卡死后续排队（错误已在 writeIndexFile 内统一 handleError）
    this.indexSaveChain = run.catch(() => undefined);
    await run;
  }

  /** `saveIndex` 的实际落盘体（串行执行，不再有并发 rename） */
  private async writeIndexFile(): Promise<void> {
    try {
      const indexData = {
        version: '1.0',
        timestamp: new Date().toISOString(),
        // GitHub #187：token 数组是可重算派生数据，不落盘（索引体积与每轮写入成本显著下降）
        memories: Array.from(this.memoryIndex.values()).map((item) => {
          const persisted = { ...item } as Partial<MemoryIndexItem>;
          delete persisted.nameTokens;
          delete persisted.contentTokens;
          delete persisted.tagTokens;
          return persisted;
        }),
      };

      await writeFileAtomic(
        this.indexFilePath,
        encodePayload(JSON.stringify(indexData))
      );
      await this.recordIndexFileStamp();
    } catch (error) {
      await handleError(error, {
        module: 'memory:retriever',
        action: 'save_index',
      });
    }
  }

  private async recordIndexFileStamp(): Promise<void> {
    try {
      const stat = await fs.stat(this.indexFilePath);
      this.lastIndexFileStamp = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      // @ignore-catch — 索引文件 stat 失败时重置文件签名
      this.lastIndexFileStamp = null;
    }
  }

  /**
   * 若磁盘索引文件签名变化（另一进程写入/删除），强制重载索引（GitHub #177）。
   */
  private async refreshIndexIfChanged(): Promise<void> {
    let stamp: string;
    try {
      const stat = await fs.stat(this.indexFilePath);
      stamp = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      // @ignore-catch — 索引文件 stat 失败时跳过本次刷新
      return;
    }
    if (stamp === this.lastIndexFileStamp) return;
    await this.loadIndexInternal(true);
  }

  /**
   * 从文件加载索引（并发调用共享同一次在途加载）
   */
  loadIndex(): Promise<void> {
    return this.loadIndexInternal(false);
  }

  private loadIndexInternal(force: boolean): Promise<void> {
    if (this.indexLoadPromise) return this.indexLoadPromise;
    this.indexLoadPromise = this.doLoadIndex(force).finally(() => {
      this.indexLoadPromise = null;
    });
    return this.indexLoadPromise;
  }

  private async doLoadIndex(force: boolean = false): Promise<void> {
    // 如果内存索引已通过扫描/增量写入加载，跳过加载以避免覆盖
    if (!force && this.memoryIndex.size > 0) {
      this.indexLoaded = true;
      return;
    }

    // issue #86：记录加载开始时的变更代次；读盘期间若有 updateIndex /
    // removeFromIndex，则改为"合并"而非清空覆盖。
    const startGeneration = this.indexMutationGeneration;
    const startRebuildGeneration = this.indexRebuildGeneration;
    this.indexLoadsInFlight += 1;

    try {
      let stamp: string;
      try {
        const stat = await fs.stat(this.indexFilePath);
        stamp = `${stat.mtimeMs}:${stat.size}`;
      } catch {
        // @ignore-catch — 索引文件 stat 失败时跳过本次加载
        return;
      }

      const content = await fs.readFile(this.indexFilePath, 'utf8');
      const result = decodePayload(content);
      if (result.status === 'corrupt') {
        this.lastIndexFileStamp = stamp;
        logger.warn('记忆索引文件校验失败（checksum 不匹配），已忽略', {
          path: this.indexFilePath,
        });
        return;
      }
      const indexData = JSON.parse(result.payload);

      if (indexData.memories && Array.isArray(indexData.memories)) {
        // 加载期间发生过全量重建 ⇒ 内存索引已是最新，忽略旧索引文件快照
        if (this.indexRebuildGeneration !== startRebuildGeneration) {
          this.indexLoaded = true;
          await this.recordIndexFileStamp();
          return;
        }
        const mutatedDuringLoad =
          this.indexMutationGeneration !== startGeneration;
        if (!mutatedDuringLoad) {
          this.memoryIndex.clear();
        }

        for (const memoryData of indexData.memories) {
          if (!memoryData || typeof memoryData !== 'object') continue;
          // GitHub #729：非法日期回退/忽略，避免 Invalid Date 绕过过期过滤
          const now = new Date();
          const createdAt = parseIndexDate(memoryData.createdAt, now);
          const updatedAt = parseIndexDate(memoryData.updatedAt, createdAt);
          memoryData.createdAt = createdAt;
          memoryData.updatedAt = updatedAt;
          if (
            memoryData.expiresAt !== undefined &&
            memoryData.expiresAt !== null
          ) {
            const parsed = parseIndexOptionalDate(memoryData.expiresAt);
            if (parsed) memoryData.expiresAt = parsed;
            else delete memoryData.expiresAt;
          }
          if (
            memoryData.verifiedAt !== undefined &&
            memoryData.verifiedAt !== null
          ) {
            const parsed = parseIndexOptionalDate(memoryData.verifiedAt);
            if (parsed) memoryData.verifiedAt = parsed;
            else delete memoryData.verifiedAt;
          }
          if (memoryData.ruleNote?.testedAt) {
            const parsed = parseIndexOptionalDate(memoryData.ruleNote.testedAt);
            if (parsed) memoryData.ruleNote.testedAt = parsed;
            else delete memoryData.ruleNote.testedAt;
          }
          // 兼容旧索引（含 token 数组）与新索引（派生字段按需重建）
          memoryData.nameTokens =
            memoryData.nameTokens ?? this.tokenize(memoryData.name);
          memoryData.contentTokens =
            memoryData.contentTokens ?? this.tokenize(memoryData.content);
          memoryData.tagTokens =
            memoryData.tagTokens ??
            (Array.isArray(memoryData.tags)
              ? memoryData.tags.flatMap((tag: string) => this.tokenize(tag))
              : []);

          if (mutatedDuringLoad) {
            // 内存中已有更新 / 已在加载期间移除的条目不得被旧索引覆盖
            if (
              this.memoryIndex.has(memoryData.id) ||
              this.removedIndexIdsDuringLoad.has(memoryData.id)
            ) {
              continue;
            }
          }

          // issue #107：过期 / 已弃用条目不进入检索索引
          if (!MemoryRetrieverImpl.isIndexItemRecallable(memoryData)) {
            continue;
          }

          this.memoryIndex.set(memoryData.id, memoryData);
        }

        this.indexLoaded = true;
        this.lastIndexFileStamp = stamp;
      }
    } catch (error) {
      await handleError(error, {
        module: 'memory:retriever',
        action: 'load_index',
      });
      this.indexLoaded = false;
    } finally {
      this.indexLoadsInFlight -= 1;
      if (this.indexLoadsInFlight === 0) {
        this.removedIndexIdsDuringLoad.clear();
      }
    }
  }

  /**
   * 获取记忆索引
   * @returns 记忆索引
   */
  getMemoryIndex(): Map<string, MemoryIndexItem> {
    return this.memoryIndex;
  }

  /**
   * 清除记忆索引
   */
  clearMemoryIndex(): void {
    this.memoryIndex.clear();
    this.indexMutationGeneration += 1;
    this.indexLoaded = false;
  }

  /**
   * 获取索引大小
   * @returns 索引大小
   */
  getIndexSize(): number {
    return this.memoryIndex.size;
  }

  /**
   * 语义相似度搜索
   * @param query 查询字符串
   * @param limit 返回数量限制
   * @param threshold 相似度阈值（0-1）
   * @returns 排序后的相似记忆结果
   */
  async retrieveBySimilarity(
    query: string,
    limit?: number,
    threshold?: number
  ): Promise<SimilarMemoryResult[]> {
    await this.refreshIndexIfChanged();
    if (this.memoryIndex.size === 0 && !this.indexLoaded) {
      await this.scanMemoryDirectory();
    }

    const resultLimit = limit ?? this.searchConfig.query.maxResults;
    const minScore = threshold ?? this.searchConfig.query.minScore;
    const queryEmb = (await this.embedPort?.embedOne(query)) ?? [];
    const currentModel = await this.getEmbeddingModelName();

    // Phase 3: 关键词预筛选 — 先用关键词评分筛选 top-30，减少 embedding API 调用量
    const PRESCREEN_LIMIT = 30;
    const allItems = Array.from(this.memoryIndex.values()).filter((item) =>
      MemoryRetrieverImpl.isIndexItemRecallable(item)
    );
    const scoredItems = allItems.map((item) => ({
      item,
      kwScore: this.calculateRelevanceScore(item, query),
    }));
    scoredItems.sort((a, b) => b.kwScore - a.kwScore);
    const prescreenedItems = scoredItems.slice(0, PRESCREEN_LIMIT);
    // issue #104：已有缓存向量（含从 SQLite 恢复的）不受关键词 top-30 预筛限制——
    // 否则与查询语义相关但无词面重合的记忆永远不进入向量计算。仅对**未缓存**条目
    // 保留 top-30 预筛以限制 embedding API 调用量。
    const prescreenedIds = new Set(prescreenedItems.map(({ item }) => item.id));
    const cachedVectorItems = scoredItems.filter(({ item }) => {
      if (prescreenedIds.has(item.id)) return false;
      const cached = this.vectorCache.get(item.id);
      return (
        !!cached && cached.model === currentModel && cached.vector.length > 0
      );
    });
    const semanticItems = [...prescreenedItems, ...cachedVectorItems];

    const results: SimilarMemoryResult[] = [];

    for (const { item } of semanticItems) {
      const memory = this.indexItemToMemory(item);
      const textToEmbed =
        `${item.name} ${item.description} ${item.content}`.substring(0, 8000);

      let vector: number[];
      const cached = this.vectorCache.get(item.id);
      if (cached && cached.model === currentModel) {
        vector = cached.vector;
      } else {
        vector = (await this.embedPort?.embedOne(textToEmbed)) ?? [];
        this.vectorCache.set(item.id, { vector, model: currentModel });
        // P1-1（2026-11-25）：写回持久层；空向量 = 嵌入不可用 ⇒ 不落库
        if (vector.length > 0)
          this.persistVector(item.id, vector, currentModel);
      }

      const similarity = this.cosineSimilarity(queryEmb, vector);
      if (similarity >= minScore) {
        results.push({ memory, similarity });
      }
    }

    results.sort((a, b) => b.similarity - a.similarity);

    // 召回 fallback：如果 embedding 返回不足 top-K，用关键词评分补足
    if (results.length < resultLimit) {
      const resultIds = new Set(results.map((r) => r.memory.id));
      // 从预筛选之外的项目中补充
      const remaining = scoredItems.slice(PRESCREEN_LIMIT);
      // 也检查参与语义计算的条目中被 embedding 阈值过滤掉的
      const preselectedButNotInResults = semanticItems.filter(
        ({ item }) => !resultIds.has(item.id)
      );
      const allFallbackCandidates = [
        ...preselectedButNotInResults,
        ...remaining,
      ].sort((a, b) => b.kwScore - a.kwScore);

      for (const { item } of allFallbackCandidates) {
        if (results.length >= resultLimit) break;
        if (resultIds.has(item.id)) continue;
        const memory = this.indexItemToMemory(item);
        results.push({ memory, similarity: minScore * 0.8 }); // 标记为 fallback 结果
        resultIds.add(item.id);
      }
    }

    // 触发后台预取：为未缓存的记忆项入队向量嵌入任务
    if (this.prefetchQueue) {
      const uncached = Array.from(this.memoryIndex.values())
        .filter((item) => !this.vectorCache.has(item.id))
        .map((item) => ({
          id: item.id,
          priority: item.priority,
        }));
      if (uncached.length > 0) {
        this.prefetchQueue.enqueueBatch(uncached, (id) =>
          this.prefetchVectorForItem(id)
        );
      }
    }

    return results.slice(0, resultLimit);
  }

  /**
   * 混合搜索（关键词+语义）
   * 使用配置中的 vectorWeight / textWeight 进行加权合并
   * @param query 查询字符串
   * @param limit 返回数量限制
   * @returns 排序后的记忆列表
   */
  async hybridSearch(query: string, limit?: number): Promise<Memory[]> {
    this.lastSearchDiagnostics = {
      degraded: false,
      mode: 'standard',
      reasons: [],
    };
    const resultLimit = limit ?? this.searchConfig.query.maxResults;
    const hybridConfig = this.searchConfig.query.hybrid;
    const keywordResults = await this.retrieve(query, resultLimit * 2);
    /** 按排名归一化关键词分（与原实现逐字一致） */
    const normalizedKeywordScore = (index: number): number =>
      keywordResults.length > 1 ? 1 - index / (keywordResults.length - 1) : 1;

    if (!hybridConfig?.enabled) {
      // P1-1（2026-11-25）：关键词模式同样应用 decay / mmr / typeQuota；
      // 三者默认关闭 ⇒ 与原实现（直接 slice）逐字一致。
      const ranked: SimilarMemoryResult[] = keywordResults.map(
        (memory, index) => ({
          memory,
          similarity: normalizedKeywordScore(index),
        })
      );
      const adjusted = await this.applyRankingAdjustments(
        ranked,
        query,
        resultLimit
      );
      return adjusted.slice(0, resultLimit).map((r) => r.memory);
    }

    let semanticResults: SimilarMemoryResult[] = [];
    try {
      semanticResults = await this.retrieveBySimilarity(query, resultLimit * 2);
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      this.lastSearchDiagnostics = {
        degraded: true,
        mode: 'keyword-only',
        reasons: ['semantic-search-unavailable'],
      };
      logger.warn('语义搜索不可用（向量服务未连接），降级为纯关键词搜索', {
        error: errorMsg,
      });
    }
    const { vectorWeight, textWeight } = hybridConfig;

    const scoreMap = new Map<
      string,
      { memory: Memory; keywordScore: number }
    >();

    for (let i = 0; i < keywordResults.length; i++) {
      const mem = keywordResults[i];
      scoreMap.set(mem.id, {
        memory: mem,
        keywordScore: normalizedKeywordScore(i),
      });
    }

    const semanticScoreMap = new Map<string, number>();
    const allResults: Memory[] = [];

    for (const { memory: mem, similarity } of semanticResults) {
      semanticScoreMap.set(mem.id, similarity);
      if (!scoreMap.has(mem.id)) {
        scoreMap.set(mem.id, { memory: mem, keywordScore: 0 });
      }
    }

    for (const { memory: mem } of semanticResults) {
      if (!allResults.find((m) => m.id === mem.id)) {
        allResults.push(mem);
      }
    }
    for (let i = 0; i < keywordResults.length; i++) {
      if (!allResults.find((m) => m.id === keywordResults[i].id)) {
        allResults.push(keywordResults[i]);
      }
    }

    const scoredResults: { memory: Memory; score: number }[] = [];

    for (const mem of allResults) {
      const entry = scoreMap.get(mem.id);
      const keywordScore = entry?.keywordScore ?? 0;
      const semanticScore = semanticScoreMap.get(mem.id) ?? 0;
      const score = textWeight * keywordScore + vectorWeight * semanticScore;
      scoredResults.push({ memory: mem, score });
    }

    scoredResults.sort((a, b) => b.score - a.score);
    const adjusted = await this.applyRankingAdjustments(
      scoredResults.map(({ memory, score }) => ({
        memory,
        similarity: score,
      })),
      query,
      resultLimit
    );
    return adjusted.slice(0, resultLimit).map((r) => r.memory);
  }

  /**
   * 应用可选的排序调整（P1-1，2026-11-25）：时序衰减 → MMR → 类型配额。
   *
   * 三者默认关闭；**全关时原样返回**（不重排）⇒ 与旧行为逐字一致。
   * 说明：`applyMMR` 需要查询向量且候选两两相似度（N² 次嵌入），只在显式开启时执行，
   * 且查询向量取不到（嵌入服务不可用）时跳过。
   */
  private async applyRankingAdjustments(
    ranked: SimilarMemoryResult[],
    query: string,
    limit: number
  ): Promise<SimilarMemoryResult[]> {
    const { temporalDecay, mmr, typeQuota } = this.searchConfig.query;
    let adjusted = ranked;

    if (temporalDecay?.enabled) {
      MemoryRetrieverImpl.applyTemporalDecay(adjusted, temporalDecay);
      adjusted = [...adjusted].sort((a, b) => b.similarity - a.similarity);
    }

    if (mmr?.enabled) {
      try {
        const queryEmb = (await this.embedPort?.embedOne(query)) ?? [];
        if (queryEmb.length > 0) {
          adjusted = await MemoryRetrieverImpl.applyMMR(
            adjusted,
            queryEmb,
            mmr.lambda,
            limit
          );
        }
      } catch (err) {
        // #2066：嵌入故障降级保留原排序，避免整个检索失败
        logger.warn('MMR 重排失败，保留关键词/语义原排序', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (typeQuota && Object.keys(typeQuota).length > 0) {
      adjusted = this.applyTypeQuota(adjusted, typeQuota, limit);
    }

    return adjusted;
  }

  /**
   * 按类型配额截断（配额键 = `metadata.type`）。
   * 达到配额的条目**跳过**（不回填）⇒ 最终条数可能少于 limit。
   */
  private applyTypeQuota(
    ranked: SimilarMemoryResult[],
    quota: Record<string, number>,
    limit: number
  ): SimilarMemoryResult[] {
    const used = new Map<string, number>();
    const out: SimilarMemoryResult[] = [];
    for (const item of ranked) {
      if (out.length >= limit) break;
      const type = item.memory.metadata.type;
      const cap = quota[type];
      if (cap !== undefined) {
        const count = used.get(type) ?? 0;
        if (count >= cap) continue;
        used.set(type, count + 1);
      }
      out.push(item);
    }
    return out;
  }
}
