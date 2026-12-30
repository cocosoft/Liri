/**
 * 预编译摘要持久化 (KnowledgeDigestService)
 * 对标 OpenClaw vault 双缓存架构：文件系统 + digest 缓存
 *
 * 职责：
 *   1. 扫描知识库目录，提取 frontmatter 摘要信息
 *   2. 将摘要持久化到 .knowledge-cache/digest.json
 *   3. 提供快速查询接口，避免重复读取文件
 *   4. 通过 mtime 检测自动失效重建
 */
import { readdir, readFile, mkdir, stat } from 'fs/promises';
import { writeFileAtomic } from '@openliri/infra/utils/atomicFileWrite';
import { join, relative } from 'path';
import { existsSync } from 'fs';
import { getLogger } from '@openliri/infra/monitoring';
import { resolveKnowledgeDir } from '@openliri/infra/environment';
import { globalEventBus, type EventBus } from '@openliri/kernel';
import { parseKnowledgeFrontmatter, parseTags } from './frontmatter';

const logger = getLogger('knowledge:knowledgeDigestService');

export interface DocDigest {
  path: string;
  title: string;
  summary: string;
  tags: string[];
  category: string;
  wordCount: number;
  lastModified: string;
  lineCount: number;
}

export interface DigestCache {
  version: number;
  updatedAt: string;
  docs: DocDigest[];
}

const DIGEST_VERSION = 1;
const DIGEST_FILENAME = 'digest.json';

/**
 * 路径是否位于 `rootDir` 内（含 rootDir 自身）。
 *
 * 入参可为**绝对或相对**路径：本文件内 digest 的 `path` 是**相对 knowledgeRoot**
 * 的路径（`checkStaleness` 用 `join(knowledgeRoot, doc.path)` 还原），故统一归一化
 * 分隔符后按 `/` 边界比较；不用裸 `startsWith` 以免 `botany` 误吞 `botany2`。
 */
function isUnderDir(filePath: string, rootDir: string): boolean {
  const norm = (p: string) => p.replaceAll('\\', '/').replace(/\/+$/, '');
  const file = norm(filePath);
  const root = norm(rootDir);
  return file === root || file.startsWith(root + '/');
}

function cloneDigest(doc: DocDigest): DocDigest {
  return { ...doc, tags: [...doc.tags] };
}

function isValidDigestCache(value: unknown): value is DigestCache {
  if (!value || typeof value !== 'object') return false;
  const cache = value as Record<string, unknown>;
  if (
    cache.version !== DIGEST_VERSION ||
    !Array.isArray(cache.docs) ||
    // issue #2121：updatedAt 必须是非空字符串
    typeof cache.updatedAt !== 'string' ||
    cache.updatedAt.length === 0
  ) {
    return false;
  }
  return cache.docs.every((item) => {
    if (!item || typeof item !== 'object') return false;
    const doc = item as Record<string, unknown>;
    return (
      typeof doc.path === 'string' &&
      typeof doc.title === 'string' &&
      typeof doc.summary === 'string' &&
      typeof doc.category === 'string' &&
      typeof doc.lastModified === 'string' &&
      typeof doc.wordCount === 'number' &&
      Number.isFinite(doc.wordCount) &&
      doc.wordCount >= 0 &&
      typeof doc.lineCount === 'number' &&
      Number.isFinite(doc.lineCount) &&
      doc.lineCount >= 0 &&
      Array.isArray(doc.tags) &&
      doc.tags.every((tag) => typeof tag === 'string')
    );
  });
}

function countWords(text: string): number {
  const cjkCount = (text.match(/[\u3400-\u9FFF\uF900-\uFAFF]/g) ?? []).length;
  const nonCjkCount = text
    .replace(/[\u3400-\u9FFF\uF900-\uFAFF]/g, ' ')
    .split(/\s+/)
    .filter(Boolean).length;
  return cjkCount + nonCjkCount;
}

/**
 * 预编译摘要服务
 */
export class KnowledgeDigestService {
  private knowledgeRoot: string;
  private cacheDir: string;
  private cachePath: string;
  private cached: DigestCache | null = null;
  private building: Promise<DigestCache> | null = null;
  /** 缓存代数：invalidate 时递增，用于丢弃构建期间已过期的结果 */
  private generation = 0;

  constructor(eventBus?: EventBus) {
    this.knowledgeRoot = resolveKnowledgeDir();
    this.cacheDir = join(this.knowledgeRoot, '.knowledge-cache');
    this.cachePath = join(this.cacheDir, DIGEST_FILENAME);
    eventBus?.subscribe('knowledge:changed', () => this.invalidate());
  }

  /** 知识变更后使内存缓存失效；下次查询重新做陈旧检查/重建 */
  invalidate(): void {
    this.cached = null;
    this.generation += 1;
  }

  /**
   * 获取摘要缓存路径
   */
  getCachePath(): string {
    return this.cachePath;
  }

  /**
   * 构建或刷新摘要缓存
   */
  async buildDigest(): Promise<DigestCache> {
    const startGeneration = this.generation;
    const docs: DocDigest[] = [];
    const files = await this.collectDocFiles();

    for (const filePath of files) {
      const digest = await this.extractDigest(filePath);
      if (digest) docs.push(digest);
    }

    const cache: DigestCache = {
      version: DIGEST_VERSION,
      updatedAt: new Date().toISOString(),
      docs,
    };

    if (this.generation === startGeneration) {
      await this.persistDigest(cache);
      if (this.generation === startGeneration) {
        this.cached = cache;
      }
    } else {
      logger.info('摘要构建期间发生失效，丢弃过期缓存', {
        startGeneration,
        currentGeneration: this.generation,
      });
    }

    logger.info(`摘要缓存已构建: ${docs.length} 个文档`);

    return { ...cache, docs: cache.docs.map(cloneDigest) };
  }

  /**
   * 加载摘要缓存（优先使用缓存，失效时自动重建）
   */
  async loadDigest(): Promise<DigestCache> {
    let cache: DigestCache;
    if (this.cached) {
      cache = this.cached;
    } else if (this.building) {
      cache = await this.building;
    } else {
      const startGeneration = this.generation;
      const promise = this.loadOrBuild(startGeneration).finally(() => {
        if (this.building === promise) this.building = null;
      });
      this.building = promise;
      cache = await promise;
    }
    return { ...cache, docs: cache.docs.map(cloneDigest) };
  }

  private async loadOrBuild(startGeneration: number): Promise<DigestCache> {
    if (existsSync(this.cachePath)) {
      try {
        const content = await readFile(this.cachePath, 'utf-8');
        const parsed: unknown = JSON.parse(content);

        if (!isValidDigestCache(parsed)) {
          logger.warning('摘要缓存结构非法，将重建', {
            cachePath: this.cachePath,
          });
        } else {
          const needsRebuild = await this.checkStaleness(parsed);
          if (!needsRebuild) {
            if (this.generation === startGeneration) {
              this.cached = parsed;
            }
            return parsed;
          }
        }
      } catch (error) {
        logger.warning('摘要缓存读取失败，将重建', { error });
      }
    }

    return this.buildDigest();
  }

  /**
   * 按关键词搜索摘要
   *
   * @param domain S5 / issue #15（2026-10-29）：可选知识域。给定时**只返回**落在
   *   `domains/{domain}/` 下的条目 —— `DocDigest` 没有 domain 字段，且其 `path` 是
   *   **相对 knowledgeRoot** 的路径 ⇒ 按相对前缀 `domains/<name>` 判定。
   */
  async searchDigest(query: string, domain?: string): Promise<DocDigest[]> {
    if (typeof query !== 'string') return [];
    const cache = await this.loadDigest();
    const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return [];
    const normalizedDomain =
      typeof domain === 'string' ? domain.trim() || undefined : undefined;
    const relDomainDir = normalizedDomain
      ? `domains/${normalizedDomain}`
      : undefined;

    return cache.docs
      .filter((doc) => {
        if (relDomainDir && !isUnderDir(doc.path, relDomainDir)) return false;
        const haystack = [doc.title, doc.summary, ...doc.tags, doc.category]
          .join('\n')
          .toLowerCase();
        return tokens.every((token) => haystack.includes(token));
      })
      .map(cloneDigest);
  }

  /**
   * 获取所有文档摘要
   */
  async getAllDigests(): Promise<DocDigest[]> {
    const cache = await this.loadDigest();
    return cache.docs.map(cloneDigest);
  }

  /**
   * 按标签筛选文档
   */
  async getDocsByTag(tag: string): Promise<DocDigest[]> {
    const lowerTag = typeof tag === 'string' ? tag.trim().toLowerCase() : '';
    if (!lowerTag) return [];
    const cache = await this.loadDigest();

    return cache.docs
      .filter((doc) =>
        (doc.tags ?? []).some(
          (t) => typeof t === 'string' && t.trim().toLowerCase() === lowerTag
        )
      )
      .map(cloneDigest);
  }

  /**
   * 收集所有 Markdown 文件
   */
  private async collectDocFiles(): Promise<string[]> {
    const files: string[] = [];

    async function walk(dir: string): Promise<void> {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (err) {
        logger.warn('摘要服务目录读取失败，跳过', {
          dir,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name.toLowerCase() === 'raw')
          continue;
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(fullPath);
        } else if (entry.isFile() && entry.name.endsWith('.md')) {
          files.push(fullPath);
        }
      }
    }

    await walk(this.knowledgeRoot);
    // issue #2081：根目录 index.md / log.md 是导航与日志，不作为知识文档生成摘要
    return files.filter((filePath) => {
      const rel = relative(this.knowledgeRoot, filePath).replace(/\\/g, '/');
      return rel !== 'index.md' && rel !== 'log.md';
    });
  }

  /**
   * 从单个文件提取摘要
   */
  private async extractDigest(filePath: string): Promise<DocDigest | null> {
    const relPath = relative(this.knowledgeRoot, filePath);
    try {
      const content = await readFile(filePath, 'utf-8');
      const stats = await stat(filePath);

      const { frontmatter, body } = parseKnowledgeFrontmatter(content);
      const wordCount = countWords(body);
      const lineCount = body.split('\n').length;
      const fallbackSummary = body.trim().replace(/\s+/g, ' ').slice(0, 200);
      const summary =
        frontmatter.summary || (fallbackSummary ? `${fallbackSummary}...` : '');

      return {
        path: relPath,
        title: frontmatter.title || relPath.replace(/\.md$/, ''),
        summary,
        tags: frontmatter.tags ? parseTags(frontmatter.tags) : [],
        category: frontmatter.category || '知识库',
        wordCount,
        lastModified: stats.mtime.toISOString(),
        lineCount,
      };
    } catch (err) {
      logger.warn('单文件摘要提取失败，跳过', {
        filePath,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /**
   * 判断缓存是否失效
   * 比较缓存中每个文件的 lastModified 与实际文件 mtime
   */
  private async checkStaleness(cache: DigestCache): Promise<boolean> {
    for (const doc of cache.docs) {
      const fullPath = join(this.knowledgeRoot, doc.path);
      try {
        const stats = await stat(fullPath);
        if (stats.mtime.toISOString() !== doc.lastModified) {
          return true;
        }
      } catch {
        return true;
      }
    }

    const currentFiles = await this.collectDocFiles();
    if (currentFiles.length !== cache.docs.length) {
      return true;
    }

    return false;
  }

  /**
   * 持久化摘要到缓存文件
   */
  private async persistDigest(cache: DigestCache): Promise<void> {
    await mkdir(this.cacheDir, { recursive: true });
    await writeFileAtomic(this.cachePath, JSON.stringify(cache, null, 2));
  }
}

/**
 * 构建全局摘要服务实例
 */
let defaultDigestService: KnowledgeDigestService | null = null;

export function getDefaultDigestService(): KnowledgeDigestService {
  if (!defaultDigestService) {
    defaultDigestService = new KnowledgeDigestService(globalEventBus);
  }
  return defaultDigestService;
}
