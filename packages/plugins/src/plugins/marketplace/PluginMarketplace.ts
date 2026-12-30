/**
 * PluginMarketplace 插件市场
 * 提供插件市场的浏览、搜索、安装功能
 * 支持多版本、本地缓存、远程同步和更新检查
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { resolvePluginsCacheDir } from '@openliri/infra/environment';
import { handleError } from '@openliri/infra/error';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('plugins:marketplace:PluginMarketplace');

/**
 * 市场插件信息
 */
export interface MarketplacePlugin {
  id: string;
  name: string;
  description: string;
  version: string;
  author: string;
  tags: string[];
  downloads: number;
  rating: number;
  updatedAt: string;
  repository?: string;
  homepage?: string;
  license?: string;
  /** 插件类型（PY-6：'python' 表示 Python 插件，市场页据此显示语言标签） */
  type?: string;
}

/**
 * 插件版本元数据
 */
export interface MarketPluginVersion {
  version: string;
  releaseNotes?: string;
  publishedAt: string;
  minimumEngineVersion?: string;
  dependencies?: Array<{ name: string; version: string }>;
}

/**
 * 市场搜索选项
 */
export interface MarketplaceSearchOptions {
  query?: string;
  tags?: string[];
  author?: string;
  sortBy?: 'downloads' | 'rating' | 'updated' | 'name';
  sortOrder?: 'asc' | 'desc';
  page?: number;
  pageSize?: number;
}

/**
 * 市场搜索结果
 */
export interface MarketplaceSearchResult {
  plugins: MarketplacePlugin[];
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
}

/**
 * 更新检查结果
 */
export interface MarketUpdateInfo {
  pluginId: string;
  pluginName: string;
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  releaseNotes?: string;
}

/**
 * 缓存元数据
 */
interface CacheMeta {
  cachedAt: number;
  ttlMs: number;
  etag?: string;
}

/**
 * B5-2㊽ 按域消歧：原 `DEFAULT_CACHE_TTL_MS` 与 chat/services/ImageDownloader 的图片缓存 TTL
 * 异值异域，按 plugins 域职责正名（市场元数据缓存 1h）。
 */
const MARKETPLACE_CACHE_TTL_MS = 3600 * 1000;

interface NormalizedCatalogEntry {
  plugin: MarketplacePlugin;
  versions: MarketPluginVersion[];
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function clampInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function clampLimit(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(100, Math.max(1, Math.floor(value)));
}

function parseVersionParts(version: string): {
  core: number[];
  prerelease: string;
} {
  const cleaned = version.trim().replace(/^v/i, '').split('+')[0];
  const dashIndex = cleaned.indexOf('-');
  const coreStr = dashIndex >= 0 ? cleaned.slice(0, dashIndex) : cleaned;
  const prerelease = dashIndex >= 0 ? cleaned.slice(dashIndex + 1) : '';
  const core = coreStr.split('.').map((part) => {
    const num = parseInt(part, 10);
    return Number.isFinite(num) ? num : 0;
  });
  return { core, prerelease };
}

function compareVersionStrings(a: string, b: string): number {
  const aParsed = parseVersionParts(a);
  const bParsed = parseVersionParts(b);

  for (let i = 0; i < Math.max(aParsed.core.length, bParsed.core.length); i++) {
    const aVal = aParsed.core[i] || 0;
    const bVal = bParsed.core[i] || 0;
    if (aVal > bVal) return 1;
    if (aVal < bVal) return -1;
  }

  if (aParsed.prerelease === bParsed.prerelease) return 0;
  if (!aParsed.prerelease) return 1;
  if (!bParsed.prerelease) return -1;
  return aParsed.prerelease.localeCompare(bParsed.prerelease, undefined, {
    numeric: true,
  });
}

/** issue #2167：版本约束匹配（支持 ^ ~ >= <= > < = 与 ||） */
function versionSatisfies(version: string, range: string): boolean {
  const constraint = range.trim();
  if (!constraint || constraint === '*' || constraint === 'latest') return true;
  return constraint.split('||').some((part) =>
    part
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .every((token) => {
        const match = /^(\^|~|>=|<=|>|<|=)?\s*(.+)$/.exec(token);
        if (!match) return true;
        const op = match[1] ?? '=';
        const target = match[2]!.trim();
        const cmp = compareVersionStrings(version, target);
        if (op === '=') return cmp === 0;
        if (op === '>=') return cmp >= 0;
        if (op === '<=') return cmp <= 0;
        if (op === '>') return cmp > 0;
        if (op === '<') return cmp < 0;
        const v = parseVersionParts(version).core;
        const t = parseVersionParts(target).core;
        if (op === '^') {
          if (cmp < 0) return false;
          if ((t[0] ?? 0) > 0) return (v[0] ?? 0) === (t[0] ?? 0);
          if ((t[1] ?? 0) > 0)
            return (v[0] ?? 0) === 0 && (v[1] ?? 0) === (t[1] ?? 0);
          return (
            (v[0] ?? 0) === 0 &&
            (v[1] ?? 0) === 0 &&
            (v[2] ?? 0) === (t[2] ?? 0)
          );
        }
        if (op === '~') {
          if (cmp < 0) return false;
          return (v[0] ?? 0) === (t[0] ?? 0) && (v[1] ?? 0) === (t[1] ?? 0);
        }
        return true;
      })
  );
}

function normalizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [
    ...new Set(
      raw
        .filter((tag): tag is string => typeof tag === 'string')
        .map((tag) => tag.trim())
        .filter(Boolean)
    ),
  ];
}

function cloneMarketplacePlugin(plugin: MarketplacePlugin): MarketplacePlugin {
  return { ...plugin, tags: [...plugin.tags] };
}

function cloneMarketVersion(version: MarketPluginVersion): MarketPluginVersion {
  return {
    ...version,
    ...(version.dependencies
      ? { dependencies: version.dependencies.map((dep) => ({ ...dep })) }
      : {}),
  };
}

function normalizeRemoteCatalog(data: unknown): NormalizedCatalogEntry[] {
  if (!Array.isArray(data)) {
    throw new Error('远端插件目录格式无效');
  }
  const entries: NormalizedCatalogEntry[] = [];
  for (const raw of data) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const version = typeof item.version === 'string' ? item.version.trim() : '';
    if (!id || !name || !version) continue;

    const tags = normalizeTags(item.tags);
    const versionMap = new Map<string, MarketPluginVersion>();
    if (Array.isArray(item.versions)) {
      for (const rawVersion of item.versions) {
        if (!rawVersion || typeof rawVersion !== 'object') continue;
        const v = rawVersion as Record<string, unknown>;
        const versionStr =
          typeof v.version === 'string' ? v.version.trim() : '';
        const publishedAt =
          typeof v.publishedAt === 'string' ? v.publishedAt : '';
        if (!versionStr || !publishedAt) continue;
        const rawDependencies = Array.isArray(v.dependencies)
          ? (v.dependencies as unknown[])
          : [];
        const dependencies = rawDependencies
          .filter(
            (dep): dep is { name: string; version: string } =>
              !!dep &&
              typeof dep === 'object' &&
              typeof (dep as { name?: unknown }).name === 'string' &&
              typeof (dep as { version?: unknown }).version === 'string'
          )
          .map((dep) => ({
            name: dep.name,
            version: dep.version,
          }));
        const minimumEngineVersion =
          typeof v.minimumEngineVersion === 'string' &&
          v.minimumEngineVersion.trim()
            ? v.minimumEngineVersion.trim()
            : undefined;
        versionMap.set(versionStr, {
          version: versionStr,
          publishedAt,
          ...(typeof v.releaseNotes === 'string'
            ? { releaseNotes: v.releaseNotes }
            : {}),
          ...(dependencies.length > 0 ? { dependencies } : {}),
          ...(minimumEngineVersion !== undefined
            ? { minimumEngineVersion }
            : {}),
        });
      }
    }
    const versions = [...versionMap.values()].sort((a, b) =>
      compareVersionStrings(a.version, b.version)
    );

    const repository = optionalString(item.repository);
    const homepage = optionalString(item.homepage);
    const license = optionalString(item.license);
    const type = optionalString(item.type);

    entries.push({
      plugin: {
        id,
        name,
        version,
        description:
          typeof item.description === 'string' ? item.description : '',
        author:
          typeof item.author === 'string' && item.author
            ? item.author
            : 'unknown',
        tags,
        downloads:
          typeof item.downloads === 'number' && Number.isFinite(item.downloads)
            ? item.downloads
            : 0,
        rating:
          typeof item.rating === 'number' && Number.isFinite(item.rating)
            ? item.rating
            : 0,
        updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : '',
        ...(repository !== undefined ? { repository } : {}),
        ...(homepage !== undefined ? { homepage } : {}),
        ...(license !== undefined ? { license } : {}),
        ...(type !== undefined ? { type } : {}),
      },
      versions,
    });
  }
  return entries;
}

function getCacheDir(): string {
  // 2026-08-06 路径收敛：市场缓存统一 ~/.pyapp/plugins/cache
  return resolvePluginsCacheDir();
}

function getCacheFilePath(): string {
  return join(getCacheDir(), 'marketplace-catalog.json');
}

function getCacheMetaFilePath(): string {
  return join(getCacheDir(), 'marketplace-catalog-meta.json');
}

/**
 * 市场安装结果
 */
export interface MarketInstallResult {
  success: boolean;
  pluginName: string;
  version: string;
  resolvedDependencies: Array<{ name: string; version: string }>;
  warnings: string[];
  error?: string;
}

/**
 * ClawHub 插件市场
 * 对标 OpenClaw 的 ClawHub 市场系统
 */
export class PluginMarketplace {
  private plugins: Map<string, MarketplacePlugin> = new Map();
  private versions: Map<string, MarketPluginVersion[]> = new Map();
  private catalogUrl: string;
  private cacheDir: string;
  private cacheAvailable = false;
  private syncSeq = 0;

  constructor(catalogUrl?: string) {
    this.catalogUrl = catalogUrl || 'https://registry.openliri.com/plugins';
    this.cacheDir = getCacheDir();
    this.loadLocalCache();
  }

  /**
   * 搜索插件
   */
  search(options: MarketplaceSearchOptions): MarketplaceSearchResult {
    let results = Array.from(this.plugins.values());

    if (options.query) {
      const q = options.query.trim().toLowerCase();
      if (q) {
        results = results.filter(
          (p) =>
            p.name.toLowerCase().includes(q) ||
            p.description.toLowerCase().includes(q) ||
            p.tags.some((t) => t.toLowerCase().includes(q)) ||
            p.author.toLowerCase().includes(q)
        );
      }
    }

    if (options.tags && options.tags.length > 0) {
      const tagFilters = options.tags
        .map((tag) => tag.trim().toLowerCase())
        .filter(Boolean);
      if (tagFilters.length > 0) {
        results = results.filter((p) =>
          p.tags.some((tag) => tagFilters.includes(tag.trim().toLowerCase()))
        );
      }
    }

    if (options.author) {
      const authorQuery = options.author.trim().toLowerCase();
      if (authorQuery) {
        results = results.filter((p) =>
          p.author.toLowerCase().includes(authorQuery)
        );
      }
    }

    const sortBy = options.sortBy || 'downloads';
    const sortOrder = options.sortOrder || 'desc';

    results.sort((a, b) => {
      let cmp = 0;
      switch (sortBy) {
        case 'downloads':
          cmp = a.downloads - b.downloads;
          break;
        case 'rating':
          cmp = a.rating - b.rating;
          break;
        case 'updated': {
          const ts = (value: string): number => {
            const parsed = new Date(value).getTime();
            return Number.isFinite(parsed) ? parsed : 0;
          };
          cmp = ts(a.updatedAt) - ts(b.updatedAt);
          break;
        }
        case 'name':
          cmp = a.name.localeCompare(b.name);
          break;
      }
      return sortOrder === 'desc' ? -cmp : cmp;
    });

    const requestedPage = clampInt(options.page, 1, 1, Number.MAX_SAFE_INTEGER);
    const pageSize = clampInt(options.pageSize, 20, 1, 100);
    const total = results.length;
    const maxPage = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(requestedPage, maxPage);
    const start = (page - 1) * pageSize;
    const paged = results
      .slice(start, start + pageSize)
      .map(cloneMarketplacePlugin);

    return {
      plugins: paged,
      total,
      page,
      pageSize,
      hasMore: start + pageSize < total,
    };
  }

  /**
   * 获取插件详情
   */
  getPlugin(id: string): MarketplacePlugin | undefined {
    const plugin = this.plugins.get(id);
    return plugin ? cloneMarketplacePlugin(plugin) : undefined;
  }

  /**
   * 获取插件的所有可用版本
   */
  getPluginVersions(id: string): MarketPluginVersion[] {
    return (this.versions.get(id) || []).map(cloneMarketVersion);
  }

  /**
   * 获取插件的最新版本号
   */
  getLatestVersion(id: string): string | undefined {
    const versions = this.versions.get(id);
    if (!versions || versions.length === 0) {
      const plugin = this.plugins.get(id);
      return plugin?.version;
    }
    return versions[versions.length - 1].version;
  }

  /**
   * 检查是否有可用更新
   */
  checkForUpdates(
    pluginId: string,
    currentVersion: string
  ): MarketUpdateInfo | undefined {
    const plugin = this.plugins.get(pluginId);
    if (!plugin) return undefined;

    const latestVersion = this.getLatestVersion(pluginId);
    if (!latestVersion) return undefined;

    const updateAvailable =
      this.compareVersions(latestVersion, currentVersion) > 0;

    const versions = this.versions.get(pluginId);
    const latestMeta = versions ? versions[versions.length - 1] : undefined;

    return {
      pluginId,
      pluginName: plugin.name,
      currentVersion,
      latestVersion,
      updateAvailable,
      releaseNotes: latestMeta?.releaseNotes,
    };
  }

  /**
   * 检查所有已安装插件的更新
   */
  checkAllForUpdates(
    installedPlugins: Array<{ id: string; version: string }>
  ): MarketUpdateInfo[] {
    const results: MarketUpdateInfo[] = [];
    for (const installed of installedPlugins) {
      const info = this.checkForUpdates(installed.id, installed.version);
      if (info) {
        results.push(info);
      }
    }
    return results;
  }

  /**
   * 获取分类列表
   */
  getCategories(): Array<{ name: string; count: number }> {
    const tagCount = new Map<string, { name: string; count: number }>();
    for (const plugin of this.plugins.values()) {
      for (const tag of plugin.tags) {
        const key = tag.trim().toLowerCase();
        if (!key) continue;
        const existing = tagCount.get(key);
        if (existing) {
          existing.count++;
        } else {
          tagCount.set(key, { name: tag.trim(), count: 1 });
        }
      }
    }
    return Array.from(tagCount.values()).sort(
      (a, b) => b.count - a.count || a.name.localeCompare(b.name)
    );
  }

  /**
   * 获取热门插件
   */
  getTopPlugins(limit: number = 10): MarketplacePlugin[] {
    return Array.from(this.plugins.values())
      .sort((a, b) => b.downloads - a.downloads)
      .slice(0, clampLimit(limit, 10))
      .map(cloneMarketplacePlugin);
  }

  /**
   * 获取推荐插件
   */
  getRecommendedPlugins(limit: number = 5): MarketplacePlugin[] {
    return Array.from(this.plugins.values())
      .sort((a, b) => b.rating - a.rating)
      .slice(0, clampLimit(limit, 5))
      .map(cloneMarketplacePlugin);
  }

  /**
   * 注册插件到市场
   */
  registerPlugin(plugin: MarketplacePlugin): void {
    this.plugins.set(plugin.id, cloneMarketplacePlugin(plugin));
  }

  /**
   * 注册插件版本
   */
  registerPluginVersion(id: string, version: MarketPluginVersion): void {
    const existing = this.versions.get(id) || [];
    const cloned = cloneMarketVersion(version);
    const idx = existing.findIndex((v) => v.version === cloned.version);
    if (idx >= 0) {
      existing[idx] = cloned;
    } else {
      existing.push(cloned);
    }
    existing.sort((a, b) => this.compareVersions(a.version, b.version));
    this.versions.set(id, existing);
  }

  /**
   * 从远程同步市场数据（带本地缓存）
   */
  async syncFromRemote(force: boolean = false): Promise<boolean> {
    const syncId = ++this.syncSeq;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10_000);
    try {
      if (!force) {
        const meta = this.readCacheMeta();
        if (
          meta &&
          Date.now() - meta.cachedAt < meta.ttlMs &&
          this.cacheAvailable
        ) {
          return true;
        }
      }

      const headers: Record<string, string> = {};
      const meta = this.readCacheMeta();
      if (meta?.etag && !force && this.cacheAvailable) {
        headers['If-None-Match'] = meta.etag;
      }

      const response = await fetch(this.catalogUrl, {
        headers,
        signal: controller.signal,
      });
      if (response.status === 304) {
        if (!this.cacheAvailable) return false;
        if (syncId !== this.syncSeq) return false;
        this.writeCacheMeta({
          cachedAt: Date.now(),
          ttlMs: MARKETPLACE_CACHE_TTL_MS,
          etag: meta?.etag,
        });
        return true;
      }

      if (!response.ok) return false;

      const rawData: unknown = await response.json();
      const entries = normalizeRemoteCatalog(rawData);
      if (
        Array.isArray(rawData) &&
        rawData.length > 0 &&
        entries.length === 0
      ) {
        throw new Error('远端插件目录无有效条目');
      }
      if (syncId !== this.syncSeq) return false;
      this.plugins.clear();
      this.versions.clear();
      for (const { plugin, versions } of entries) {
        this.plugins.set(plugin.id, plugin);
        this.versions.set(plugin.id, versions);
      }

      const etag = response.headers.get('etag') || undefined;
      // issue #2209：catalog 写盘失败时不得更新 meta/ETag 或标记缓存可用
      const cacheSaved = this.saveCatalogToCache(
        entries.map(({ plugin, versions }) => ({
          ...plugin,
          versions,
        }))
      );
      if (!cacheSaved) {
        this.cacheAvailable = false;
        return false;
      }
      this.writeCacheMeta({
        cachedAt: Date.now(),
        ttlMs: MARKETPLACE_CACHE_TTL_MS,
        etag,
      });
      this.cacheAvailable = true;

      return true;
    } catch {
      // @ignore-catch — 市场操作失败返回 false（外部网络依赖，失败按不可用处理）
      return false;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * 同步远程目录后搜索（远端失败时使用本地缓存/空结果，不抛错）
   */
  async searchSynced(
    options: MarketplaceSearchOptions
  ): Promise<MarketplaceSearchResult> {
    await this.syncFromRemote();
    return this.search(options);
  }

  /**
   * 注册插件更新（发布新版本）
   */
  publishPluginVersion(
    id: string,
    name: string,
    description: string,
    author: string,
    tags: string[],
    version: MarketPluginVersion
  ): boolean {
    const existing = this.plugins.get(id);
    if (!existing) {
      const newPlugin: MarketplacePlugin = {
        id,
        name,
        description,
        version: version.version,
        author,
        tags: normalizeTags(tags),
        downloads: 0,
        rating: 0,
        updatedAt: version.publishedAt,
      };
      this.plugins.set(id, newPlugin);
    } else {
      if (this.compareVersions(version.version, existing.version) > 0) {
        existing.version = version.version;
        existing.updatedAt = version.publishedAt;
        existing.name = name;
        existing.description = description;
        existing.author = author;
        existing.tags = normalizeTags(tags);
      }
    }

    this.registerPluginVersion(id, version);
    return true;
  }

  /**
   * 获取缓存是否有效
   */
  isCacheValid(): boolean {
    if (!this.cacheAvailable) return false;
    const meta = this.readCacheMeta();
    if (!meta) return false;
    return Date.now() - meta.cachedAt < meta.ttlMs;
  }

  /**
   * 获取缓存过期时间（剩余毫秒）
   */
  getCacheTimeToLive(): number {
    if (!this.cacheAvailable) return 0;
    const meta = this.readCacheMeta();
    if (!meta) return 0;
    const remaining = meta.ttlMs - (Date.now() - meta.cachedAt);
    return remaining > 0 ? remaining : 0;
  }

  /**
   * 比较两个版本号
   */
  private compareVersions(a: string, b: string): number {
    return compareVersionStrings(a, b);
  }

  /**
   * 保存目录到本地缓存
   */
  private saveCatalogToCache(data: unknown): boolean {
    try {
      if (!existsSync(this.cacheDir)) {
        mkdirSync(this.cacheDir, { recursive: true });
      }
      writeFileSync(getCacheFilePath(), JSON.stringify(data, null, 2), 'utf-8');
      return true;
    } catch (err) {
      handleError(err, {
        module: 'plugins:marketplace',
        action: 'saveCacheFile',
      });
      return false;
    }
  }

  /**
   * 从本地缓存加载目录
   */
  private loadLocalCache(): void {
    try {
      const filePath = getCacheFilePath();
      if (!existsSync(filePath)) return;

      const raw = readFileSync(filePath, 'utf-8');
      const entries = normalizeRemoteCatalog(JSON.parse(raw));
      this.plugins.clear();
      this.versions.clear();
      for (const { plugin, versions } of entries) {
        this.plugins.set(plugin.id, plugin);
        this.versions.set(plugin.id, versions);
      }
      this.cacheAvailable = true;
    } catch (err) {
      // 缓存加载失败不中断

      handleError(err, {
        module: 'plugins:marketplace',
        action: 'loadCacheFile',
      });
    }
  }

  /**
   * 读取缓存元数据
   */
  private readCacheMeta(): CacheMeta | null {
    try {
      const filePath = getCacheMetaFilePath();
      if (!existsSync(filePath)) return null;
      const raw = readFileSync(filePath, 'utf-8');
      return JSON.parse(raw) as CacheMeta;
    } catch {
      // @ignore-catch — 缓存元数据解析失败返回 null（损坏缓存按无缓存处理）
      return null;
    }
  }

  /**
   * 写入缓存元数据
   */
  private writeCacheMeta(meta: CacheMeta): void {
    try {
      if (!existsSync(this.cacheDir)) {
        mkdirSync(this.cacheDir, { recursive: true });
      }
      writeFileSync(
        getCacheMetaFilePath(),
        JSON.stringify(meta, null, 2),
        'utf-8'
      );
    } catch (err) {
      // 元数据写入失败不中断

      handleError(err, {
        module: 'plugins:marketplace',
        action: 'saveMetadataFile',
      });
    }
  }

  /**
   * 从市场安装插件并解析依赖
   * 整合 PluginDependencyManager 和 dependencyResolver
   */
  async installFromMarket(
    pluginId: string,
    version?: string
  ): Promise<MarketInstallResult> {
    const plugin = this.plugins.get(pluginId);
    if (!plugin) {
      return {
        success: false,
        pluginName: pluginId,
        version: version || 'unknown',
        resolvedDependencies: [],
        warnings: [],
        error: `插件 "${pluginId}" 不存在于市场中`,
      };
    }

    const targetVersion =
      version || this.getLatestVersion(pluginId) || plugin.version;
    const warnings: string[] = [];

    const allVersions = this.versions.get(pluginId) || [];
    const targetMeta = allVersions.find((v) => v.version === targetVersion);
    const depList = targetMeta?.dependencies || [];

    const resolvedDependencies: Array<{ name: string; version: string }> = [];

    if (depList.length > 0) {
      try {
        const { resolveDependencyClosure } =
          await import('../utils/dependencyResolver.js');
        const { parsePluginIdentifier } =
          await import('../utils/pluginIdentifier.js');

        // issue #2167：先按声明版本约束递归选择依赖版本，再按选中版本元数据解析闭包
        const selectedVersions = new Map<string, string>();
        const visitDependency = (
          rawName: string,
          constraint?: string
        ): void => {
          if (selectedVersions.has(rawName)) return;
          const versions = this.versions.get(rawName) || [];
          const sorted = [...versions].sort((a, b) =>
            compareVersionStrings(a.version, b.version)
          );
          const matched = sorted.filter((v) =>
            constraint ? versionSatisfies(v.version, constraint) : true
          );
          const chosen = matched[matched.length - 1];
          if (!chosen) {
            warnings.push(
              `依赖 "${rawName}${constraint ? `@${constraint}` : ''}" 无满足版本`
            );
            return;
          }
          selectedVersions.set(rawName, chosen.version);
          for (const dep of chosen.dependencies ?? []) {
            const depName = parsePluginIdentifier(dep.name).name ?? dep.name;
            visitDependency(depName, dep.version);
          }
        };
        for (const dep of depList) {
          const depName = parsePluginIdentifier(dep.name).name ?? dep.name;
          visitDependency(depName, dep.version);
        }

        const qualifiedId = `${pluginId}@marketplace`;
        const alreadyEnabled = new Set<string>();

        const result = await resolveDependencyClosure(
          qualifiedId,
          async (id: string) => {
            // 评审修订 v4（P1-8）：split('@')[0] 启发式改用 parsePluginIdentifier
            const rawName = parsePluginIdentifier(id).name ?? id;
            const marketPlugin = this.plugins.get(rawName);
            if (!marketPlugin) return null;

            const pVersions = this.versions.get(rawName) || [];
            const requestedVersion = selectedVersions.get(rawName);
            const pSelected = requestedVersion
              ? pVersions.find((v) => v.version === requestedVersion)
              : pVersions[pVersions.length - 1];
            const pDeps =
              pSelected?.dependencies?.map((d) => {
                const depName = parsePluginIdentifier(d.name).name ?? d.name;
                return depName;
              }) || [];

            return { dependencies: pDeps };
          },
          alreadyEnabled
        );

        if (!result.ok) {
          const reason = result.reason;
          if (reason === 'cycle') {
            warnings.push(`依赖检测到循环引用: ${result.chain.join(' -> ')}`);
          } else if (reason === 'not-found') {
            warnings.push(
              `依赖 "${result.missing}" 未找到（由 ${result.requiredBy} 引用）`
            );
          } else if (reason === 'cross-marketplace') {
            warnings.push(
              `跨市场依赖 "${result.dependency}" 不被允许（由 ${result.requiredBy} 引用）`
            );
          }
        } else if (result.ok && result.closure.length > 1) {
          for (const depId of result.closure) {
            if (depId === qualifiedId) continue;
            const rawName = parsePluginIdentifier(depId).name ?? depId;
            const depPlugin = this.plugins.get(rawName);
            const selectedVersion = selectedVersions.get(rawName);
            if (!depPlugin || !selectedVersion) continue;
            resolvedDependencies.push({
              name: rawName,
              version: selectedVersion,
            });
          }
        }
      } catch (error) {
        warnings.push(
          `依赖解析出错: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }

    return {
      success: true,
      pluginName: plugin.name,
      version: targetVersion,
      resolvedDependencies,
      warnings,
    };
  }
}

export const pluginMarketplace = new PluginMarketplace();
