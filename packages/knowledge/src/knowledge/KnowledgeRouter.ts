// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * 统一知识路由 — KnowledgeRouter
 *
 * 双通道搜索：
 *   - KeywordChannel：倒排索引 + 分层权重（迁移自 docs/KnowledgeRouter）
 *   - SemanticChannel：向量嵌入 + 余弦相似度（基于 SemanticStore 持久化存储）
 *
 * 合并策略：RRF（Reciprocal Rank Fusion），消除 HybridKnowledgeRouter 的内存 vectorIndex 数组
 *
 * 对比旧 HybridKnowledgeRouter：
 *   - 旧：SemanticChannel 每次重建内存 VectorIndex[]，重启后不持久
 *   - 新：直接依赖 SemanticStore 做向量检索，持久化存储、重启不丢
 */

import { getKnowledgeRuntime, type KnowledgeEmbeddingManager } from './runtime';
import type {
  IKnowledgeSearch,
  KnowledgeRoute,
  KnowledgeRouterOptions,
  FileDocsProvider,
} from '@openliri/docs';
import { getLogger } from '@openliri/infra/monitoring';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';
import type { SemanticStore } from './semantic/store';
import type { IVectorStore } from './semantic/IVectorStore';
import type { RerankService } from './RerankService';
import { COMMON_STOP_WORDS } from './stopwords';
import type { EventBus } from '@openliri/kernel';
import type { KnowledgeGraph } from './graph/KnowledgeGraph';
import {
  isPathWithin,
  resolveDataSubDir,
  resolveKnowledgeDir,
} from '@openliri/infra/environment';
import { readFile, writeFile, mkdir } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { KnowledgeConfig } from './KnowledgeConfig';
import { knowledgeMonitor } from './KnowledgeMonitor';
import {
  KNOWLEDGE_SEARCH_CACHE_MAX_SIZE,
  KNOWLEDGE_SEARCH_CACHE_TTL_MS,
} from './defaults';
import { SearchCache } from './search/SearchCache';
import { reciprocalRankFusion, rrfMaxScore } from '@openliri/infra/utils/rrf';

const logger = getLogger('knowledge:router');

/** 带权重的文档条目 */
interface WeightedDoc {
  docPath: string;
  title: string;
  category: string;
  content: string;
  isKnowledgeDoc: boolean;
  source?: string;
  /** 域名称（从路径中解析，如 "domains/botany/wiki/doc.md" → "botany"） */
  domain?: string;
  /** frontmatter tags（供标签过滤搜索使用） */
  tags?: string[];
}

/** 混合搜索配置 */
interface HybridConfig {
  keywordWeight?: number; // default 0.4
  semanticWeight?: number; // default 0.6
  semanticThreshold?: number; // default 0.3
  keywordFetchMultiplier?: number; // default 3
}

const DEFAULT_HYBRID_CONFIG: Required<HybridConfig> = {
  keywordWeight: 0.4,
  semanticWeight: 0.6,
  semanticThreshold: 0.3,
  keywordFetchMultiplier: 3,
};

/** 索引用 content 截断长度 */
const INDEX_CONTENT_MAX_LEN = 2000;
/** 文档数上限 */
const MAX_DOCS = 5000;
/** 软告警阈值（百分比） */
const DOCS_WARNING_RATIO = 0.8;


interface IndexCacheEntry {
  title: string;
  category: string;
  docPath: string;
  isKnowledgeDoc: boolean;
  /** D4（2026-09-08）：截断正文快照——恢复后 keyword 内容命中/片段不再失效（原 content 置空） */
  contentPreview: string;
  /** D4：写入时的文件 mtime/size，供 stat 级缓存校验（替代逐条 sha256 全量比对） */
  mtimeMs?: number;
  size?: number;
  domain?: string;
  tags?: string[];
  tokens: string[];
}

interface IndexCache {
  version: 3;
  docs: IndexCacheEntry[];
}

/**
 * 统一知识路由
 */
export class KnowledgeRouter implements IKnowledgeSearch {
  private providers: FileDocsProvider[];
  private knownUsernames: string[];
  private docs: WeightedDoc[] = [];
  private initialized: boolean = false;
  private _embeddingManager?: KnowledgeEmbeddingManager;

  /** 惰性 embeddingManager：首次使用才读取 globalEmbeddingManager（避免循环导入 TDZ） */
  private get embeddingManager(): KnowledgeEmbeddingManager {
    this._embeddingManager ??= getKnowledgeRuntime().getEmbeddingManager();
    return this._embeddingManager;
  }
  private hybridConfig: Required<HybridConfig>;
  /**
   * @deprecated 使用 vectorStore 替代。保留以兼容旧调用方。
   */
  private semanticStore?: SemanticStore;
  /** 向量存储实例（IVectorStore 接口，优先于 semanticStore 使用） */
  private vectorStore?: IVectorStore;
  /** 知识图谱实例（可选，用于 GraphRAG 增强） */
  private knowledgeGraph?: KnowledgeGraph;
  /** 重排序服务（可选，用于检索结果精排） */
  private rerankService?: RerankService;

  /** 标题倒排索引：lowerTitle → 文档，O(1) 精确查找 */
  private titleIndex: Map<string, WeightedDoc> = new Map();

  /** Token 倒排索引：token → 文档索引集合，O(k) 关键词查找 */
  private tokenIndex: Map<string, Set<number>> = new Map();

  /** 索引缓存路径 */
  private indexCachePath: string;

  /** 搜索缓存：queryKey → result（TTL + 容量上限） */
  private searchCache = new SearchCache<KnowledgeRoute[]>(
    KNOWLEDGE_SEARCH_CACHE_TTL_MS,
    KNOWLEDGE_SEARCH_CACHE_MAX_SIZE
  );

  constructor(
    providers: FileDocsProvider | FileDocsProvider[],
    embeddingManager?: KnowledgeEmbeddingManager,
    knownUsernames: string[] = [],
    knowledgeConfig?: KnowledgeConfig,
    semanticStore?: SemanticStore,
    eventBus?: EventBus,
    knowledgeGraph?: KnowledgeGraph,
    vectorStore?: IVectorStore,
    rerankService?: RerankService
  ) {
    this.providers = Array.isArray(providers) ? providers : [providers];
    this.knownUsernames = knownUsernames;
    // 惰性绑定：运行时端口在首次使用时求值，避免构造期依赖组合根装配顺序
    if (embeddingManager) this._embeddingManager = embeddingManager;
    this.semanticStore = semanticStore;
    this.vectorStore = vectorStore;
    this.knowledgeGraph = knowledgeGraph;
    this.rerankService = rerankService;

    // 从 KnowledgeConfig 读取搜索配置，merge 到 hybridConfig
    const configSearch = knowledgeConfig?.search;
    this.hybridConfig = {
      ...DEFAULT_HYBRID_CONFIG,
      ...(configSearch
        ? {
            keywordWeight: configSearch.keywordWeight,
            semanticWeight: configSearch.semanticWeight,
            semanticThreshold: configSearch.semanticThreshold,
          }
        : {}),
    };
    this.indexCachePath = join(
      resolveDataSubDir(''),
      'knowledge',
      'cache',
      'inverted-index.json'
    );

    // 监听知识变更事件，实现增量索引更新
    eventBus?.subscribe('knowledge:changed', (event: unknown) => {
      const evt = event as { action: string; filePath: string };
      if (evt.action === 'deleted') {
        this.removeFromIndex(evt.filePath);
      } else {
        // created/updated 通过 buildIndex 全量刷新（保守方案确保一致性）
        void this.buildIndex();
      }
      // 清除搜索缓存（知识已变更）
      this.searchCache.clear();
    });
  }

  /**
   * 显式依赖注入（替代调用方字符串索引修改 private 字段）。
   * 注入后清空搜索缓存，避免配置/索引变化返回旧结果。
   */
  configure(deps: {
    providers?: FileDocsProvider[];
    embeddingManager?: KnowledgeEmbeddingManager;
    vectorStore?: IVectorStore;
    knowledgeGraph?: KnowledgeGraph;
    rerankService?: RerankService;
  }): void {
    if (deps.providers) this.providers = deps.providers;
    if (deps.embeddingManager) this._embeddingManager = deps.embeddingManager;
    if (deps.vectorStore) this.vectorStore = deps.vectorStore;
    if (deps.knowledgeGraph) this.knowledgeGraph = deps.knowledgeGraph;
    if (deps.rerankService) this.rerankService = deps.rerankService;
    this.searchCache.clear();
  }

  /** 读取已注入的知识图谱实例（供 app 侧血缘/清理注册使用） */
  getKnowledgeGraph(): KnowledgeGraph | undefined {
    return this.knowledgeGraph;
  }

  /** 更新已知用户名 */
  setKnownUsernames(usernames: string[]): void {
    this.knownUsernames = usernames;
  }

  /** 构建关键字索引和倒排索引 */
  async buildIndex(): Promise<void> {
    const buildStart = performance.now();
    this.searchCache.clear();
    this.docs = [];
    this.titleIndex.clear();
    this.tokenIndex.clear();

    for (const provider of this.providers) {
      const entries = await provider.buildIndex();
      const knowledgeDir = resolveKnowledgeDir();
      for (const e of entries) {
        // 来源根位于知识库根内 ⇒ 知识库文档；禁止用 '.pyapp' 路径子串判断
        // （LIRI_HOME / 用户数据目录可被重定向到不含 '.pyapp' 的路径）。
        const isKnowledgeDoc = e.source
          ? isPathWithin(knowledgeDir, e.source)
          : false;
        const domainMatch = e.relativePath.match(/(?:^|\/)domains\/([^/]+)/);
        const doc: WeightedDoc = {
          docPath: e.relativePath,
          title: e.title,
          category: e.category,
          // 与索引缓存/倒排索引同一正文边界：保证冷启动与缓存恢复后的检索行为一致
          content: e.content.slice(0, INDEX_CONTENT_MAX_LEN),
          isKnowledgeDoc,
          source: e.source,
          domain: domainMatch ? domainMatch[1] : undefined,
          tags: e.tags,
        };
        this.docs.push(doc);
      }
    }

    // 容量检查：超过上限时告警并截断
    if (this.docs.length > MAX_DOCS) {
      logger.warn('知识库文档数超过上限', {
        total: this.docs.length,
        max: MAX_DOCS,
        action: 'truncate',
      });
      this.docs = this.docs.slice(0, MAX_DOCS);
    } else if (this.docs.length > MAX_DOCS * DOCS_WARNING_RATIO) {
      logger.warn('知识库文档数接近上限', {
        total: this.docs.length,
        warningThreshold: MAX_DOCS * DOCS_WARNING_RATIO,
      });
    }

    // 构建索引 + 收集缓存条目
    const cacheEntries: IndexCacheEntry[] = [];
    for (let i = 0; i < this.docs.length; i++) {
      const doc = this.docs[i]!;
      this.titleIndex.set(doc.title.toLowerCase(), doc);

      const truncatedContent = doc.content.slice(0, INDEX_CONTENT_MAX_LEN);
      const tokens = this.tokenize(doc.title + ' ' + truncatedContent);
      for (const token of tokens) {
        const set = this.tokenIndex.get(token);
        if (set) {
          set.add(i);
        } else {
          this.tokenIndex.set(token, new Set([i]));
        }
      }

      // 缓存条目（D4：存正文截断快照 + mtime/size 由 saveIndexCache 补充 stat 清单）
      cacheEntries.push({
        title: doc.title,
        category: doc.category,
        docPath: doc.docPath,
        isKnowledgeDoc: doc.isKnowledgeDoc,
        contentPreview: truncatedContent,
        domain: doc.domain,
        tags: doc.tags,
        tokens,
      });
    }

    // 持久化索引缓存
    await this.saveIndexCache(cacheEntries);
    this.initialized = true;

    // 监控：索引构建耗时（D1：真实耗时 + 文档数，此前硬编码 0）
    // @ignore-catch — 监控记录fire-and-forget，非关键路径
    knowledgeMonitor
      .record('knowledge.index.build_time_ms', performance.now() - buildStart, {
        docCount: String(this.docs.length),
      })
      .catch(() => {});
    logger.info('索引构建完成', { docCount: this.docs.length });
  }

  /**
   * 从缓存加载索引（D4：stat 清单校验——不再逐文档读正文 + sha256 全量比对）
   */
  async tryLoadFromCache(): Promise<boolean> {
    try {
      if (!existsSync(this.indexCachePath)) return false;

      const raw = await readFile(this.indexCachePath, 'utf-8');
      const cache: IndexCache = JSON.parse(raw);
      if (cache.version !== 3 || !cache.docs?.length) return false;

      // 校验「条目数 + 每文档 mtime/size」与当前 provider 文件清单一致
      const currentStats = await this.scanProviderStats();
      if (currentStats.size !== cache.docs.length) return false;
      for (const c of cache.docs) {
        const st = currentStats.get(c.docPath);
        if (!st || st.mtimeMs !== c.mtimeMs || st.size !== c.size) return false;
      }

      // 校验通过 → 从缓存恢复索引（content=截断快照，keyword 内容命中/片段可用）
      this.docs = cache.docs.map((c) => ({
        docPath: c.docPath,
        title: c.title,
        category: c.category,
        content: c.contentPreview ?? '',
        isKnowledgeDoc: c.isKnowledgeDoc,
        domain: c.domain,
        tags: c.tags,
      }));
      for (let i = 0; i < cache.docs.length; i++) {
        const c = cache.docs[i]!;
        const doc = this.docs[i]!;
        this.titleIndex.set(doc.title.toLowerCase(), doc);
        for (const token of c.tokens) {
          const set = this.tokenIndex.get(token);
          if (set) {
            set.add(i);
          } else {
            this.tokenIndex.set(token, new Set([i]));
          }
        }
      }
      this.initialized = true;
      logger.info('索引从缓存加载（stat 清单校验通过）', {
        docCount: this.docs.length,
      });
      return true;
    } catch (err) {
      logger.debug('索引缓存加载失败，将全量重建', {
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  /** D4：各 provider 的 stat 清单（仅读目录/元数据，不读正文） */
  private async scanProviderStats(): Promise<
    Map<string, { mtimeMs: number; size: number }>
  > {
    const map = new Map<string, { mtimeMs: number; size: number }>();
    for (const provider of this.providers) {
      const scan = (
        provider as unknown as {
          scanStats?: () => Promise<
            Array<{ relativePath: string; mtimeMs: number; size: number }>
          >;
        }
      ).scanStats;
      if (typeof scan !== 'function') continue;
      try {
        const list = await scan.call(provider);
        for (const s of list) {
          map.set(s.relativePath, { mtimeMs: s.mtimeMs, size: s.size });
        }
      } catch {
        // @ignore-catch stat 失败视为无法校验 → 缓存不命中走全量重建
      }
    }
    return map;
  }

  /** 索引就绪：优先 stat 清单缓存，未命中才全量重建（缓存已存在时避免读正文） */
  async ensureIndex(): Promise<void> {
    if (this.initialized) return;
    if (await this.tryLoadFromCache()) return;
    await this.buildIndex();
  }

  private async saveIndexCache(entries: IndexCacheEntry[]): Promise<void> {
    try {
      const cacheDir = join(resolveDataSubDir(''), 'knowledge', 'cache');
      if (!existsSync(cacheDir)) {
        await mkdir(cacheDir, { recursive: true });
      }
      // D4：写入 stat 清单（mtime/size），供下次启动 stat 级校验（避免读正文/hash）
      const stats = await this.scanProviderStats();
      const docs = entries.map((e) => {
        const st = stats.get(e.docPath);
        return st ? { ...e, mtimeMs: st.mtimeMs, size: st.size } : e;
      });
      const tmpPath = this.indexCachePath + '.tmp';
      const cache: IndexCache = { version: 3, docs };
      await writeFile(tmpPath, JSON.stringify(cache), 'utf-8');
      const { rename } = await import('fs/promises');
      await rename(tmpPath, this.indexCachePath);
    } catch (err) {
      logger.debug('索引缓存写入失败', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * 按标题精确查找文档 — O(1)
   */
  findByTitle(title: string): WeightedDoc | undefined {
    return this.titleIndex.get(title.toLowerCase().trim());
  }

  /**
   * 从索引中移除文档
   *
   * 注意：`tokenIndex` 存的是 `docs` 数组下标 ⇒ `splice` 后必须整体重建索引，
   * 否则后续文档下标全部错位（检索错配/越界）。删除成功后清空搜索缓存。
   */
  removeFromIndex(filePath: string): void {
    this.searchCache.clear();
    const normalizedFilePath = filePath.replace(/\\/g, '/');
    const docIdx = this.docs.findIndex((d) => {
      const docPath = d.docPath.replace(/\\/g, '/');
      return (
        normalizedFilePath === docPath ||
        normalizedFilePath.endsWith(`/${docPath}`)
      );
    });
    if (docIdx === -1) return;

    const doc = this.docs[docIdx]!;
    this.docs.splice(docIdx, 1);
    this.rebuildLookupIndexes();
    logger.info('已从索引中移除文档', { filePath, title: doc.title });
  }

  /** 按当前 `docs` 重建 title/token 倒排索引（保持下标一致） */
  private rebuildLookupIndexes(): void {
    this.titleIndex.clear();
    this.tokenIndex.clear();
    for (let i = 0; i < this.docs.length; i++) {
      const doc = this.docs[i]!;
      this.titleIndex.set(doc.title.toLowerCase(), doc);
      const truncatedContent = doc.content.slice(0, INDEX_CONTENT_MAX_LEN);
      const tokens = this.tokenize(doc.title + ' ' + truncatedContent);
      for (const token of tokens) {
        const set = this.tokenIndex.get(token);
        if (set) {
          set.add(i);
        } else {
          this.tokenIndex.set(token, new Set([i]));
        }
      }
    }
  }

  /** 分词 */
  private tokenize(text: string): string[] {
    return text
      .toLowerCase()
      .split(/[\s,，。、；：（）()\[\]【】{}""''「」『』《》\/\\\-]+/)
      .filter((t) => t.length > 1)
      .filter((t) => !COMMON_STOP_WORDS.has(t));
  }

  /** 提取匹配片段 */
  private extractSnippet(
    content: string,
    queryTokens: string[],
    maxLen: number = 120
  ): string {
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const lower = lines[i].toLowerCase();
      if (queryTokens.some((t) => lower.includes(t))) {
        let snippet = lines[i].trim();
        if (snippet.length > maxLen) {
          snippet = snippet.slice(0, maxLen) + '...';
        }
        return snippet;
      }
    }
    const firstLine = lines.find((l) => l.trim().length > 0);
    return firstLine ? firstLine.trim().slice(0, maxLen) : '';
  }

  /** B10：定位正文中首个命中查询词的行号（1 起）；无正文命中返回 undefined */
  private findFirstMatchLine(
    content: string,
    queryTokens: string[]
  ): number | undefined {
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const lower = lines[i]!.toLowerCase();
      if (queryTokens.some((t) => lower.includes(t))) return i + 1;
    }
    return undefined;
  }

  /**
   * 按域名过滤文档列表
   */
  private filterByDomain(
    docs: WeightedDoc[],
    options?: KnowledgeRouterOptions
  ): WeightedDoc[] {
    const domains =
      options?.domains ?? (options?.domain ? [options.domain] : undefined);
    if (!domains || domains.length === 0) return docs;

    return docs.filter((d) => d.domain && domains.includes(d.domain));
  }

  /**
   * 统一过滤最终路由结果（关键词 + 语义 + 图谱扩展均适用）：
   * domain/domains、onlyKnowledge、minScore 在合并后生效，避免语义/图谱绕过。
   */
  private filterRoutes(
    routes: KnowledgeRoute[],
    options?: KnowledgeRouterOptions
  ): KnowledgeRoute[] {
    const domains =
      options?.domains ?? (options?.domain ? [options.domain] : undefined);
    const onlyKnowledge = options?.onlyKnowledge === true;
    const minScore = options?.minScore;
    if (
      (!domains || domains.length === 0) &&
      !onlyKnowledge &&
      (minScore === undefined || minScore <= 0)
    ) {
      return routes;
    }
    const docByPath = new Map(this.docs.map((d) => [d.docPath, d]));
    return routes.filter((route) => {
      const doc = docByPath.get(route.docPath);
      if (onlyKnowledge) {
        const isKnowledgeDoc = doc
          ? doc.isKnowledgeDoc
          : route.isKnowledgeDoc;
        if (!isKnowledgeDoc) return false;
      }
      if (domains && domains.length > 0) {
        if (!doc?.domain || !domains.includes(doc.domain)) return false;
      }
      if (typeof minScore === 'number' && route.score < minScore) {
        return false;
      }
      return true;
    });
  }

  /**
   * 关键字搜索通道
   *
   * 使用倒排索引 tokenIndex 先做候选集交集，再在候选集上计算分层权重。
   * 权重：知识库文档(+0.5) > 用户名匹配(+0.4) > 标题匹配(+0.3) > 内容关键词匹配(+0.2) > 目录名匹配(+0.1)
   */
  private keywordSearch(
    query: string,
    maxResults: number,
    minScore: number,
    options?: KnowledgeRouterOptions
  ): KnowledgeRoute[] {
    const queryTokens = this.tokenize(query);
    const lowerQuery = query.toLowerCase();

    if (queryTokens.length === 0) {
      return [];
    }

    // 用倒排索引快速定位候选文档（取所有 token 命中文档的并集）
    const candidateIdxSet = new Set<number>();
    for (const token of queryTokens) {
      const docSet = this.tokenIndex.get(token);
      if (docSet) {
        for (const idx of docSet) {
          candidateIdxSet.add(idx);
        }
      }
    }

    // 如果没有 token 级命中，回退到全量扫描（处理生僻查询）
    let candidateDocs =
      candidateIdxSet.size > 0
        ? Array.from(candidateIdxSet).map((i) => this.docs[i]!)
        : this.docs;

    // 按域名过滤
    candidateDocs = this.filterByDomain(candidateDocs, options);

    // B4：仅知识库文档（共享单例混入 app/docs 内置文档时，供 HTTP 保持 KB-only 语义）
    if (options?.onlyKnowledge) {
      candidateDocs = candidateDocs.filter((d) => d.isKnowledgeDoc);
    }

    const results: KnowledgeRoute[] = [];

    for (const doc of candidateDocs) {
      const lowerTitle = doc.title.toLowerCase();
      const lowerCategory = doc.category.toLowerCase();
      const lowerContent = doc.content.toLowerCase();

      let bestScore = 0;
      let bestMatchType: KnowledgeRoute['matchType'] = 'keyword';

      // 知识库文档 (+0.5)
      if (doc.isKnowledgeDoc) {
        const hasMatch = queryTokens.some(
          (t) =>
            lowerTitle.includes(t) ||
            lowerContent.includes(t) ||
            lowerCategory.includes(t)
        );
        if (hasMatch) {
          bestScore = 0.5;
          bestMatchType = 'knowledge';
        }
      }

      // 用户名匹配 (+0.4)
      if (this.knownUsernames.length > 0) {
        const matchedUser = this.knownUsernames.some((u) =>
          lowerQuery.includes(u.toLowerCase())
        );
        if (
          matchedUser &&
          lowerContent.includes('@') &&
          queryTokens.some((t) => lowerContent.includes(t))
        ) {
          if (0.4 > bestScore) {
            bestScore = 0.4;
            bestMatchType = 'username';
          }
        }
      }

      // 标题匹配 (+0.3)
      const titleMatchCount = queryTokens.filter((t) =>
        lowerTitle.includes(t)
      ).length;
      if (titleMatchCount > 0) {
        const titleScore = 0.3 * (titleMatchCount / queryTokens.length);
        if (doc.isKnowledgeDoc) {
          bestScore = bestScore + titleScore;
        } else {
          bestScore = titleScore;
        }
        bestMatchType = 'title';
      }

      // 内容关键词匹配 (+0.2)
      const contentMatchCount = queryTokens.filter((t) =>
        lowerContent.includes(t)
      ).length;
      if (contentMatchCount > 0) {
        const contentScore = 0.2 * (contentMatchCount / queryTokens.length);
        if (doc.isKnowledgeDoc) {
          bestScore = bestScore + contentScore;
        } else {
          bestScore = contentScore;
        }
        bestMatchType = 'keyword';
      }

      // 目录名匹配 (+0.1)
      const dirMatchCount = queryTokens.filter((t) =>
        lowerCategory.includes(t)
      ).length;
      if (dirMatchCount > 0) {
        const dirScore = 0.1 * (dirMatchCount / queryTokens.length);
        if (doc.isKnowledgeDoc) {
          bestScore = bestScore + dirScore;
        } else {
          bestScore = dirScore;
        }
        bestMatchType = 'directory';
      }

      if (bestScore > 0 && bestScore >= minScore) {
        // B10：回填首个命中行的行号（正文命中时）——keyword 命中自此可
        // 行级定位/富化（此前落 #L1-L1 兜底，enrichContext 查不到任何块）
        const matchedLine = this.findFirstMatchLine(doc.content, queryTokens);
        results.push({
          docPath: doc.docPath,
          title: doc.title,
          score: Math.round(bestScore * 100) / 100,
          category: doc.category,
          snippet: this.extractSnippet(doc.content, queryTokens),
          matchType: bestMatchType,
          isKnowledgeDoc: doc.isKnowledgeDoc,
          tags: doc.tags,
          ...(matchedLine !== undefined
            ? { startLine: matchedLine, endLine: matchedLine }
            : {}),
        });
      }
    }

    results.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.isKnowledgeDoc !== b.isKnowledgeDoc)
        return a.isKnowledgeDoc ? -1 : 1;
      return 0;
    });

    return results.slice(0, maxResults);
  }

  /**
   * 语义搜索通道
   *
   * 优先使用 IVectorStore（当前唯一实现 JsonlVectorStore，B5 下架 sqlite_vec），
   * 不可用时回退到 SemanticStore（JSONL）。
   * 两者均不可用时返回空——search() 中的 catch 兜底确保纯关键词搜索仍可用。
   */
  private async semanticSearch(
    query: string,
    maxResults: number
  ): Promise<KnowledgeRoute[]> {
    // 优先使用 vectorStore
    if (this.vectorStore) {
      const count = await this.vectorStore.count();
      if (count === 0) {
        // D2：语义通道可用但索引为空 → 降级计数
        knowledgeMonitor
          .record('knowledge.semantic.unavailable', 1, {
            reason: 'empty_index',
          })
          .catch(() => {});
        return [];
      }
    } else if (!this.semanticStore || this.semanticStore.empty) {
      // D2：语义通道不可用（无 store 注入）→ 降级计数
      knowledgeMonitor
        .record('knowledge.semantic.unavailable', 1, {
          reason: 'no_store',
        })
        .catch(() => {});
      return [];
    }

    await this.embeddingManager.initialize();
    const queryVec = await this.embeddingManager.embedOne(query);
    if (queryVec.length === 0) return [];

    const threshold = this.hybridConfig.semanticThreshold;

    // IVectorStore 路径（异步搜索）
    if (this.vectorStore) {
      const hits = await this.vectorStore.search(
        new Float32Array(queryVec),
        maxResults,
        threshold
      );
      const docMap = new Map(this.docs.map((d) => [d.docPath, d]));
      return hits.map((hit) => {
        const doc = docMap.get(hit.entry.path);
        return {
          docPath: hit.entry.path,
          title: doc?.title ?? hit.entry.path.replace(/\.md$/i, ''),
          score: Math.round(hit.score * 100) / 100,
          category: doc?.category ?? '',
          snippet: hit.entry.text.slice(0, 120),
          matchType: 'semantic' as const,
          isKnowledgeDoc: doc?.isKnowledgeDoc ?? true,
          tags: doc?.tags,
          startLine: hit.entry.startLine,
          endLine: hit.entry.endLine,
          semanticScore: Math.round(hit.score * 100) / 100,
        };
      });
    }

    // SemanticStore 回退路径（同步搜索）
    const hits = this.semanticStore!.search(
      new Float32Array(queryVec),
      maxResults,
      threshold
    );
    const docMap = new Map(this.docs.map((d) => [d.docPath, d]));
    return hits.map((hit) => {
      const doc = docMap.get(hit.entry.path);
      return {
        docPath: hit.entry.path,
        title: doc?.title ?? hit.entry.path.replace(/\.md$/i, ''),
        score: Math.round(hit.score * 100) / 100,
        category: doc?.category ?? '',
        snippet: hit.entry.text.slice(0, 120),
        matchType: 'semantic' as const,
        isKnowledgeDoc: doc?.isKnowledgeDoc ?? true,
        startLine: hit.entry.startLine,
        endLine: hit.entry.endLine,
        semanticScore: Math.round(hit.score * 100) / 100,
      };
    });
  }

  /**
   * RRF 合并关键词与语义结果
   *
   * 真 RRF（Reciprocal Rank Fusion）：`score(d) = kw / (k + rank_kw(d) + 1) +
   * sm / (k + rank_sm(d) + 1)`，`k=60`。RRF 对排名敏感而非绝对值，更适合异质评分
   * （关键词是启发式分数，语义是余弦相似度）。
   *
   * 零拷贝：融合阶段只累计引用，`maxResults` 截断后才物化（对象分配量 O(N)→O(K)）。
   * 同键（docPath）命中两路时，`item` 取语义路（`prefer: 'last'`）——与旧实现
   * 「语义 snippet 覆盖关键词」的可见行为一致。
   *
   * **值域契约（2026-10-10 收敛）**：原始 RRF 和的上界是「各路均 `rank=0`」的
   * `Σw/(k+1)`（缺省 `k=60`、`w=[0.4,0.6]` ⇒ `1/61`），直接输出会被下游百分比/
   * 配色压成 `0.00~0.02` 三档；故此处除以该上界，把对外分还原到 `(0, 1]`（保序）。
   *
   * **matchType 契约（2026-10-10 收敛）**：同 `docPath` 同时被关键词路与语义路召回
   * ⇒ 标记 `'hybrid'`；仅单路召回时保留该路的原始 `matchType`。
   */
  private mergeResults(
    keywordResults: KnowledgeRoute[],
    semanticResults: KnowledgeRoute[],
    maxResults: number
  ): KnowledgeRoute[] {
    const { keywordWeight, semanticWeight } = this.hybridConfig;
    const entries = reciprocalRankFusion({
      lists: [keywordResults, semanticResults],
      keyOf: (r) => r.docPath,
      weights: [keywordWeight, semanticWeight],
      prefer: 'last',
    });

    // 重叠命中判定：`prefer:'last'` 下 item 取自语义路，需显式覆盖否则会被记成 semantic
    const keywordKeys = new Set(keywordResults.map((r) => r.docPath));
    const semanticKeys = new Set(semanticResults.map((r) => r.docPath));

    // 上界非正（权重全 ≤ 0）时不归一化，避免 0 除产生 NaN
    const maxTheoretical = rrfMaxScore([keywordWeight, semanticWeight]);
    const normalize = (raw: number): number =>
      maxTheoretical > 0 ? raw / maxTheoretical : raw;

    // 并列打破：score → isKnowledgeDoc → docPath
    // （RRF 已保证 score 降序 + key(docPath) 升序，此处仅补 isKnowledgeDoc 一层）
    entries.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.item.isKnowledgeDoc !== b.item.isKnowledgeDoc) {
        return a.item.isKnowledgeDoc ? -1 : 1;
      }
      return 0;
    });

    return entries.slice(0, maxResults).map((e) => ({
      ...e.item,
      score: Math.round(normalize(e.score) * 10000) / 10000,
      matchType:
        keywordKeys.has(e.key) && semanticKeys.has(e.key)
          ? 'hybrid'
          : e.item.matchType,
    }));
  }

  /**
   * 双通道混合搜索
   *
   * 同时执行关键词搜索和语义搜索，使用 RRF 合并排序。
   */
  async search(
    query: string,
    options?: KnowledgeRouterOptions
  ): Promise<KnowledgeRoute[]> {
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('knowledge.router.search', {
      'knowledge.query': query.substring(0, 200),
      'knowledge.max_results': options?.maxResults ?? 10,
    });
    const startTime = performance.now();

    try {
      if (!this.initialized) {
        await this.ensureIndex();
      }

      const maxResults = options?.maxResults ?? 10;
      const minScore = options?.minScore ?? 0;
      const offset = options?.offset ?? 0;

      // 查搜索缓存（B4：onlyKnowledge 纳入 key，避免工具/HTTP 两通道结果串缓存）
      const cacheKey = `${query}||${maxResults}||${minScore}||${offset}||${options?.domain ?? ''}||${options?.onlyKnowledge ?? false}`;
      const cached = this.searchCache.get(cacheKey);
      if (cached) {
        knowledgeMonitor
          .record(
            'knowledge.search.latency_ms',
            performance.now() - startTime,
            {
              cache: 'hit',
            }
          )
          // @ignore-catch — OTel span属性设置fire-and-forget，非关键路径
          .catch(() => {});
        span?.setAttribute('knowledge.cache', 'hit');
        otel.endSpanSafe(span);
        return cached;
      }

      const multiplier = this.hybridConfig.keywordFetchMultiplier;
      const fetchCount = (offset + maxResults) * multiplier;

      const keywordSpan = otel.startSpanSafe(
        'knowledge.router.keyword',
        {},
        span
      );
      let keywordResults: KnowledgeRoute[] = [];
      try {
        keywordResults = this.keywordSearch(
          query,
          fetchCount,
          minScore,
          options
        );
        keywordSpan?.setAttribute(
          'knowledge.keyword.count',
          keywordResults.length
        );
      } finally {
        otel.endSpanSafe(keywordSpan);
      }

      const semanticSpan = otel.startSpanSafe(
        'knowledge.router.semantic',
        {},
        span
      );
      let semanticResults: KnowledgeRoute[] = [];
      try {
        semanticResults = await this.semanticSearch(query, fetchCount);
        semanticSpan?.setAttribute(
          'knowledge.semantic.count',
          semanticResults.length
        );
      } catch (err) {
        logger.warn('语义搜索不可用，降级为纯关键词搜索', {
          error: (err as Error).message,
        });
        if (semanticSpan) {
          otel.recordEvent(semanticSpan, 'semantic_search_fallback', {
            error: (err as Error).message,
          });
        }
      } finally {
        otel.endSpanSafe(semanticSpan);
      }

      // D2：语义命中率指标（降级计数见 semanticSearch 内 knowledge.semantic.unavailable）
      knowledgeMonitor
        .record('knowledge.search.semantic_hits', semanticResults.length)
        // @ignore-catch — 监控记录fire-and-forget，非关键路径
        .catch(() => {});

      let merged = this.filterRoutes(
        this.mergeResults(keywordResults, semanticResults, fetchCount),
        options
      );

      // GraphRAG: 图感知扩展
      if (this.knowledgeGraph) {
        const graphResults = await this.graphExpand(query, maxResults);
        if (graphResults.length > 0) {
          const existingPaths = new Set(merged.map((r) => r.docPath));
          for (const gr of graphResults) {
            if (!existingPaths.has(gr.docPath)) {
              merged.push(gr);
            }
          }
          // 图谱扩展同样受 domain/onlyKnowledge/minScore 约束
          merged = this.filterRoutes(merged, options);
        }
      }

      // 重排序（如果配置了 rerankService）
      let reranked: KnowledgeRoute[] = merged;
      if (this.rerankService && merged.length > 1) {
        try {
          const rerankDocs = merged.map((r) => ({
            id: r.docPath,
            content: r.snippet,
            score: r.score,
          }));
          const result = await this.rerankService.rerank(
            query,
            rerankDocs,
            fetchCount
          );
          reranked = result
            .map((rr) => {
              const original = merged.find((m) => m.docPath === rr.id);
              return original ? { ...original, score: rr.score } : null;
            })
            .filter((r): r is KnowledgeRoute => r !== null);
        } catch (err) {
          logger.warn('重排序失败，使用原始融合结果', {
            error: (err as Error).message,
          });
        }
      }

      // 上下文富化（O6）
      const enriched = await this.enrichContext(reranked);

      const result = enriched.slice(offset, offset + maxResults);

      // 写入搜索缓存（缓存自身负责 TTL/容量淘汰）
      this.searchCache.set(cacheKey, result);

      span?.setAttribute('knowledge.cache', 'miss');
      span?.setAttribute('knowledge.result.count', result.length);
      knowledgeMonitor
        .record('knowledge.search.latency_ms', performance.now() - startTime, {
          cache: 'miss',
        })
        // @ignore-catch — 监控记录fire-and-forget，非关键路径
        .catch(() => {});
      return result;
    } catch (err) {
      otel.recordError(span, err as Error);
      throw err;
    } finally {
      otel.endSpanSafe(span);
    }
  }

  /**
   * GraphRAG 图感知扩展
   * 从查询中提取潜在实体，在 KnowledgeGraph 中查找关联边，
   * 按边关系类型动态赋权返回关联文档。
   */
  private async graphExpand(
    query: string,
    maxResults: number
  ): Promise<KnowledgeRoute[]> {
    if (!this.knowledgeGraph) return [];

    // 边关系类型权重映射
    const EDGE_WEIGHTS: Record<string, number> = {
      synonym: 0.5,
      related: 0.4,
      parent: 0.35,
      child: 0.35,
      reference: 0.25,
    };
    const DEFAULT_EDGE_WEIGHT = 0.3;

    try {
      const entityCandidates = this.tokenize(query)
        .filter((t) => t.length >= 2 && !COMMON_STOP_WORDS.has(t))
        .slice(0, 5);

      if (entityCandidates.length === 0) return [];

      // 动态实体 ID 格式：不再硬编码 domain 前缀
      const relatedEntities = new Map<string, number>(); // entity → maxWeight
      for (const entity of entityCandidates) {
        const formats = [`concept:${entity}`, `entity:${entity}`, entity];
        for (const fmt of formats) {
          try {
            const edges = await this.knowledgeGraph.queryEdges({
              entityId: fmt,
              limit: 10,
            });
            for (const e of edges) {
              const weight = EDGE_WEIGHTS[e.type] ?? DEFAULT_EDGE_WEIGHT;
              const existing = relatedEntities.get(e.from);
              if (existing === undefined || weight > existing) {
                relatedEntities.set(e.from, weight);
              }
              const existingTo = relatedEntities.get(e.to);
              if (existingTo === undefined || weight > existingTo) {
                relatedEntities.set(e.to, weight);
              }
            }
          } catch {
            // 单个查询失败不影响整体
          }
        }
      }

      if (relatedEntities.size === 0) return [];

      const results: KnowledgeRoute[] = [];
      for (const [entity, weight] of relatedEntities) {
        const entityLower = entity.toLowerCase();
        for (const doc of this.docs) {
          if (results.length >= maxResults) break;
          if (
            doc.content.toLowerCase().includes(entityLower) ||
            doc.title.toLowerCase().includes(entityLower)
          ) {
            results.push({
              docPath: doc.docPath,
              title: doc.title,
              score: weight,
              category: doc.category,
              snippet: this.extractSnippet(doc.content, [entityLower]),
              matchType: 'semantic',
              isKnowledgeDoc: doc.isKnowledgeDoc,
              tags: doc.tags,
            });
          }
        }
      }

      return results.slice(0, maxResults);
    } catch (err) {
      logger.warn('GraphRAG 扩展失败，降级为无图搜索结果', {
        error: String(err),
      });
      return [];
    }
  }

  /** 获取文档内容 */
  async getDocContent(docPath: string): Promise<string | null> {
    for (const provider of this.providers) {
      const entry = await provider.loadDoc(docPath);
      if (entry) return entry.content;
    }
    return null;
  }

  /** 获取分类列表 */
  async getCategories(): Promise<string[]> {
    const allCategories = new Set<string>();
    for (const provider of this.providers) {
      const categories = await provider.getCategories();
      categories.forEach((c) => allCategories.add(c));
    }
    return Array.from(allCategories).sort();
  }

  /**
   * 上下文富化：对融合后的检索结果附加前后块和父块内容
   * 依赖 IVectorStore 的 getById 能力获取关联分块
   */
  private async enrichContext(
    routes: KnowledgeRoute[],
    maxContextChars: number = 2000
  ): Promise<KnowledgeRoute[]> {
    if (!this.vectorStore || routes.length === 0) return routes;

    return Promise.all(
      routes.map(async (route) => {
        const chunkId = `${route.docPath}#L${route.startLine ?? 1}-L${route.endLine ?? 1}`;
        try {
          let chunk = await this.vectorStore!.getById(chunkId);
          if (!chunk && route.startLine != null) {
            // B10：keyword/标题等非语义命中行号（由关键词所在行推算）通常不等于
            // chunk 边界，精确 id 查不到——回退按 docPath 取该文档全部块，
            // 命中包含 startLine 的块再做富化
            try {
              const docChunks = await this.vectorStore!.getByPath(
                route.docPath
              );
              chunk =
                docChunks.find(
                  (c) =>
                    c.startLine <= (route.startLine as number) &&
                    (route.startLine as number) <= c.endLine
                ) ?? null;
            } catch {
              chunk = null;
            }
          }
          if (!chunk) return route;

          const contextParts: string[] = [];

          if (chunk.contextHeader) {
            contextParts.push(`[上下文] ${chunk.contextHeader}`);
          }

          if (chunk.parentChunkId) {
            try {
              const parent = await this.vectorStore!.getById(
                chunk.parentChunkId
              );
              if (parent) {
                contextParts.push(
                  `[摘要] ${parent.text.slice(0, maxContextChars)}`
                );
              }
            } catch {
              /* 父块不可用则跳过 */
            }
          }

          if (chunk.preChunkId) {
            try {
              const pre = await this.vectorStore!.getById(chunk.preChunkId);
              if (pre) {
                contextParts.push(`[上文] ${pre.text.slice(-500)}`);
              }
            } catch {
              /* 前块不可用则跳过 */
            }
          }

          if (chunk.nextChunkId) {
            try {
              const next = await this.vectorStore!.getById(chunk.nextChunkId);
              if (next) {
                contextParts.push(`[下文] ${next.text.slice(0, 500)}`);
              }
            } catch {
              /* 后块不可用则跳过 */
            }
          }

          if (contextParts.length > 0) {
            return {
              ...route,
              snippet: `${route.snippet}\n\n${contextParts.join('\n---\n')}`,
            };
          }

          return route;
        } catch {
          return route;
        }
      })
    );
  }
}

/** 默认单例 */
export const knowledgeRouter = new KnowledgeRouter([]);

/** 获取或初始化默认路由 */
export async function getKnowledgeRouter(): Promise<KnowledgeRouter> {
  const { fileDocsProvider, knowledgeDocsProvider } =
    await import('@openliri/docs/FileDocsProvider');
  knowledgeRouter.configure({
    providers: [fileDocsProvider, knowledgeDocsProvider],
  });
  await knowledgeRouter.ensureIndex();
  return knowledgeRouter;
}
