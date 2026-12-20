/**
 * 远程模板注册表（2026-12-20，OFF-20 后续）
 *
 * 从受配置的 HTTP(S) 清单（`LIRI_DOC_TEMPLATE_REGISTRY_URL` 或构造参数）读取模板目录，
 * 支持列表/搜索/安装到本地受管目录，安装后由 TemplateEngine 直接可用（含 doc_generate / MCP Resource）。
 *
 * 契约：
 * - 默认**不**自动联网；仅在显式 list/install 时请求；清单按 TTL 缓存，网络失败可回退旧缓存；
 * - 清单与模板源均校验大小/格式/名称/摘要（sha256 可选），不合法即 fail-closed 结构化报错；
 * - 模板名禁止与内置模板重名；只写受管目录（路径由名称推导，拒绝路径穿越）；
 * - 安装前编译校验 Handlebars 语法；错误统一为 `AppError`（带稳定 code），不静默成功。
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import Handlebars from 'handlebars';
import { getLogger } from '@openliri/kernel/loggerFacade.js';
import { configManager } from '@openliri/infra/config';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import {
  BUILTIN_TEMPLATES,
  type TemplateEngine,
  type TemplateMeta,
} from './TemplateEngine';
import {
  isValidTemplateName,
  readInstalledTemplateRecords,
  readInstalledTemplateSource,
  removeInstalledTemplate,
  resolveDocTemplatesRoot,
  TEMPLATE_OUTPUT_FORMATS,
  writeInstalledTemplate,
} from './TemplateStore';

const logger = getLogger('doc:template');

export const DOC_TEMPLATE_REGISTRY_URL_ENV = 'LIRI_DOC_TEMPLATE_REGISTRY_URL';

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_CACHE_TTL_MS = 10 * 60_000;
const DEFAULT_MAX_REGISTRY_BYTES = 256 * 1024;
const DEFAULT_MAX_TEMPLATE_BYTES = 64 * 1024;

export interface RemoteTemplateEntry {
  name: string;
  displayName?: string;
  outputFormat?: TemplateMeta['outputFormat'];
  description?: string;
  tags?: string[];
  version?: string;
  author?: string;
  previewImage?: string;
  /** 内联 Handlebars 模板源 */
  content?: string;
  /** 模板源 URL（可相对注册表地址） */
  url?: string;
  /** 可选：模板源 sha256（hex），提供时必须一致 */
  sha256?: string;
}

export interface RemoteTemplateManifest {
  version: 1;
  templates: RemoteTemplateEntry[];
}

export interface RemoteTemplateSummary extends Omit<
  RemoteTemplateEntry,
  'content'
> {
  /** 本地受管目录是否已有该模板（不含内置模板） */
  installed: boolean;
  /** 已安装时的本地版本（未安装时缺省） */
  installedVersion?: string;
  /** 已安装且远端内容/版本已变化（重新 install 即可更新） */
  updateAvailable: boolean;
  source: 'inline' | 'remote';
}

export interface RemoteTemplateListResult {
  registryUrl: string | null;
  templates: RemoteTemplateSummary[];
  fromCache: boolean;
  stale: boolean;
  fetchedAt: string;
}

export interface RemoteTemplateRegistryOptions {
  /** 显式注册表地址（优先于环境变量） */
  registryUrl?: string;
  /** 本地受管根目录（默认 `~/.pyapp/doc-templates`） */
  rootDir?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  cacheTtlMs?: number;
  maxRegistryBytes?: number;
  maxTemplateBytes?: number;
}

interface RegistryCachePayload {
  url: string;
  fetchedAt: string;
  manifest: RemoteTemplateManifest;
}

function registryError(
  code: string,
  message: string,
  category: ErrorCategory = ErrorCategory.VALIDATION
): AppError {
  return new AppError(message, category, ErrorSeverity.MEDIUM, code);
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * 判断已安装模板是否有可用更新（不联网）：
 * - 清单给出 sha256 ⇒ 与本地源码摘要比对；
 * - 内联 content ⇒ 与本地源码摘要比对；
 * - 版本号变化 ⇒ 视为可更新（含仅元数据变更）。
 */
function hasRemoteUpdate(
  entry: RemoteTemplateEntry,
  installedVersion: string,
  localSource: string | null
): boolean {
  if (localSource === null) return false;
  if (entry.sha256) return sha256Hex(localSource) !== entry.sha256;
  if (entry.content !== undefined) {
    if (sha256Hex(localSource) !== sha256Hex(entry.content)) return true;
  }
  const remoteVersion = entry.version ?? '0.0.0';
  return remoteVersion !== installedVersion;
}

function parseHttpUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url : null;
  } catch {
    // @ignore-catch — 非法 URL 由调用方按结构化错误处理
    return null;
  }
}

function optionalString(
  value: unknown,
  fallback: string,
  maxLength: number
): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
}

function optionalTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const tags: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    tags.push(trimmed.length > 32 ? trimmed.slice(0, 32) : trimmed);
    if (tags.length >= 20) break;
  }
  return tags;
}

/** 校验并规范化远程注册表清单（纯函数，供单测） */
export function validateRemoteTemplateManifest(
  raw: unknown
): RemoteTemplateManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw registryError(
      'DOC_TEMPLATE_REGISTRY_INVALID_MANIFEST',
      '远程模板注册表清单必须是 JSON 对象'
    );
  }
  const root = raw as Record<string, unknown>;
  if (root.version !== 1) {
    throw registryError(
      'DOC_TEMPLATE_REGISTRY_INVALID_MANIFEST',
      '远程模板注册表清单 version 必须为 1'
    );
  }
  if (!Array.isArray(root.templates)) {
    throw registryError(
      'DOC_TEMPLATE_REGISTRY_INVALID_MANIFEST',
      '远程模板注册表清单缺少 templates 数组'
    );
  }
  const seen = new Set<string>();
  const templates: RemoteTemplateEntry[] = [];
  for (let i = 0; i < root.templates.length; i++) {
    const item = root.templates[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw registryError(
        'DOC_TEMPLATE_REGISTRY_INVALID_MANIFEST',
        `templates[${i}] 必须是对象`
      );
    }
    const o = item as Record<string, unknown>;
    const name = typeof o.name === 'string' ? o.name.trim() : '';
    if (!isValidTemplateName(name)) {
      throw registryError(
        'DOC_TEMPLATE_REGISTRY_INVALID_MANIFEST',
        `templates[${i}].name 非法：仅允许 [a-z0-9-] 且最长 64 字符`
      );
    }
    if (seen.has(name)) {
      throw registryError(
        'DOC_TEMPLATE_REGISTRY_INVALID_MANIFEST',
        `模板名重复：${name}`
      );
    }
    seen.add(name);
    let outputFormat: TemplateMeta['outputFormat'] | undefined;
    if (o.outputFormat !== undefined) {
      if (
        typeof o.outputFormat !== 'string' ||
        !TEMPLATE_OUTPUT_FORMATS.has(o.outputFormat)
      ) {
        throw registryError(
          'DOC_TEMPLATE_REGISTRY_INVALID_MANIFEST',
          `templates[${i}].outputFormat 非法：仅支持 docx/xlsx/pptx/md`
        );
      }
      outputFormat = o.outputFormat as TemplateMeta['outputFormat'];
    }
    const content =
      typeof o.content === 'string' && o.content.trim() ? o.content : undefined;
    const url =
      typeof o.url === 'string' && o.url.trim() ? o.url.trim() : undefined;
    if (!content && !url) {
      throw registryError(
        'DOC_TEMPLATE_REGISTRY_INVALID_MANIFEST',
        `templates[${i}] 必须提供 content 或 url`
      );
    }
    let sha256: string | undefined;
    if (o.sha256 !== undefined) {
      if (typeof o.sha256 !== 'string' || !/^[a-fA-F0-9]{64}$/.test(o.sha256)) {
        throw registryError(
          'DOC_TEMPLATE_REGISTRY_INVALID_MANIFEST',
          `templates[${i}].sha256 必须是 64 位 hex`
        );
      }
      sha256 = o.sha256.toLowerCase();
    }
    templates.push({
      name,
      ...(o.displayName !== undefined
        ? { displayName: optionalString(o.displayName, name, 100) }
        : {}),
      ...(outputFormat ? { outputFormat } : {}),
      ...(o.description !== undefined
        ? { description: optionalString(o.description, '', 500) }
        : {}),
      ...(o.tags !== undefined ? { tags: optionalTags(o.tags) } : {}),
      ...(o.version !== undefined
        ? { version: optionalString(o.version, '0.0.0', 32) }
        : {}),
      ...(o.author !== undefined
        ? { author: optionalString(o.author, 'remote', 100) }
        : {}),
      ...(o.previewImage !== undefined
        ? { previewImage: optionalString(o.previewImage, '', 500) }
        : {}),
      ...(content !== undefined ? { content } : {}),
      ...(url !== undefined ? { url } : {}),
      ...(sha256 ? { sha256 } : {}),
    });
  }
  return { version: 1, templates };
}

export class RemoteTemplateRegistry {
  private readonly engine: TemplateEngine;
  private readonly options: RemoteTemplateRegistryOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly maxRegistryBytes: number;
  private readonly maxTemplateBytes: number;

  constructor(
    engine: TemplateEngine,
    options: RemoteTemplateRegistryOptions = {}
  ) {
    this.engine = engine;
    this.options = options;
    this.fetchImpl =
      options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.maxRegistryBytes =
      options.maxRegistryBytes ?? DEFAULT_MAX_REGISTRY_BYTES;
    this.maxTemplateBytes =
      options.maxTemplateBytes ?? DEFAULT_MAX_TEMPLATE_BYTES;
  }

  /** 当前生效的注册表地址（未配置返回 null，不抛错） */
  getRegistryUrl(): string | null {
    const raw =
      this.options.registryUrl?.trim() ||
      configManager.env(DOC_TEMPLATE_REGISTRY_URL_ENV)?.trim() ||
      '';
    return raw || null;
  }

  private requireRegistryUrl(): string {
    const raw = this.getRegistryUrl();
    if (!raw) {
      throw registryError(
        'DOC_TEMPLATE_REGISTRY_NOT_CONFIGURED',
        `未配置远程模板注册表地址（设置 ${DOC_TEMPLATE_REGISTRY_URL_ENV} 或传入 registryUrl）`
      );
    }
    if (!parseHttpUrl(raw)) {
      throw registryError(
        'DOC_TEMPLATE_REGISTRY_INVALID_URL',
        `远程模板注册表地址必须是 http(s) URL：${raw}`
      );
    }
    return raw;
  }

  private cacheFilePath(): string {
    return join(
      resolveDocTemplatesRoot(this.options.rootDir),
      'registry-cache.json'
    );
  }

  private readCache(): RegistryCachePayload | null {
    const path = this.cacheFilePath();
    if (!existsSync(path)) return null;
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf-8')) as {
        url?: unknown;
        fetchedAt?: unknown;
        manifest?: unknown;
      };
      if (
        typeof parsed.url !== 'string' ||
        typeof parsed.fetchedAt !== 'string'
      ) {
        return null;
      }
      const manifest = validateRemoteTemplateManifest(parsed.manifest);
      return { url: parsed.url, fetchedAt: parsed.fetchedAt, manifest };
    } catch (err) {
      // @ignore-catch — 缓存损坏/校验失败按无缓存处理，不阻塞重新拉取
      logger.warn('远程模板注册表缓存不可用，忽略', {
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  private writeCache(payload: RegistryCachePayload): void {
    const path = this.cacheFilePath();
    mkdirSync(dirname(path), { recursive: true });
    const tmpPath = `${path}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8');
      renameSync(tmpPath, path);
    } catch (err) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // @ignore-catch — 临时文件清理失败不覆盖主错误
      }
      logger.warn('远程模板注册表缓存写入失败', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async fetchText(url: string, purpose: string): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json, text/plain;q=0.9, */*;q=0.5',
          'User-Agent': 'Liri-DocTemplates/1.0',
        },
        signal: controller.signal,
      });
      if (!res.ok) {
        throw registryError(
          'DOC_TEMPLATE_REGISTRY_FETCH_FAILED',
          `${purpose}请求失败：HTTP ${res.status}`,
          ErrorCategory.NETWORK
        );
      }
      return await res.text();
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (controller.signal.aborted) {
        throw registryError(
          'DOC_TEMPLATE_REGISTRY_FETCH_FAILED',
          `${purpose}请求超时（${this.timeoutMs}ms）`,
          ErrorCategory.NETWORK
        );
      }
      const message = err instanceof Error ? err.message : String(err);
      throw registryError(
        'DOC_TEMPLATE_REGISTRY_FETCH_FAILED',
        `${purpose}请求失败：${message}`,
        ErrorCategory.NETWORK
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchManifest(url: string): Promise<RemoteTemplateManifest> {
    const text = await this.fetchText(url, '远程模板注册表');
    if (Buffer.byteLength(text, 'utf8') > this.maxRegistryBytes) {
      throw registryError(
        'DOC_TEMPLATE_REGISTRY_INVALID_MANIFEST',
        `远程模板注册表清单超过大小上限（${this.maxRegistryBytes} 字节）`
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // @ignore-catch — 非 JSON 清单统一按结构化错误上报
      throw registryError(
        'DOC_TEMPLATE_REGISTRY_INVALID_MANIFEST',
        '远程模板注册表清单不是合法 JSON'
      );
    }
    return validateRemoteTemplateManifest(parsed);
  }

  private async loadManifest(options: { refresh?: boolean } = {}): Promise<{
    url: string;
    manifest: RemoteTemplateManifest;
    fromCache: boolean;
    stale: boolean;
    fetchedAt: string;
  }> {
    const url = this.requireRegistryUrl();
    const cached = this.readCache();
    const now = Date.now();
    if (!options.refresh && cached && cached.url === url) {
      const age = now - Date.parse(cached.fetchedAt);
      if (Number.isFinite(age) && age >= 0 && age <= this.cacheTtlMs) {
        return {
          url,
          manifest: cached.manifest,
          fromCache: true,
          stale: false,
          fetchedAt: cached.fetchedAt,
        };
      }
    }
    try {
      const manifest = await this.fetchManifest(url);
      const fetchedAt = new Date().toISOString();
      this.writeCache({ url, fetchedAt, manifest });
      return { url, manifest, fromCache: false, stale: false, fetchedAt };
    } catch (err) {
      if (cached && cached.url === url) {
        logger.warn('远程模板注册表刷新失败，回退缓存清单', {
          error: err instanceof Error ? err.message : String(err),
        });
        return {
          url,
          manifest: cached.manifest,
          fromCache: true,
          stale: true,
          fetchedAt: cached.fetchedAt,
        };
      }
      throw err;
    }
  }

  /** 列出远程注册表中的模板（可按名称/显示名/描述/标签过滤） */
  async list(
    options: { refresh?: boolean; query?: string } = {}
  ): Promise<RemoteTemplateListResult> {
    const loaded = await this.loadManifest({ refresh: options.refresh });
    const localRecords = new Map(
      readInstalledTemplateRecords(this.options.rootDir).map((rec) => [
        rec.meta.name,
        rec,
      ])
    );
    const query = options.query?.trim().toLowerCase() ?? '';
    const templates: RemoteTemplateSummary[] = loaded.manifest.templates
      .filter((entry) => {
        if (!query) return true;
        return [
          entry.name,
          entry.displayName ?? '',
          entry.description ?? '',
          ...(entry.tags ?? []),
        ].some((text) => text.toLowerCase().includes(query));
      })
      .map((entry) => {
        const { content: _content, ...rest } = entry;
        const local = localRecords.get(entry.name);
        const localSource = local
          ? readInstalledTemplateSource(this.options.rootDir, entry.name)
          : null;
        return {
          ...rest,
          installed: Boolean(local),
          source: entry.content !== undefined ? 'inline' : 'remote',
          updateAvailable: local
            ? hasRemoteUpdate(entry, local.meta.version, localSource)
            : false,
          ...(local ? { installedVersion: local.meta.version } : {}),
        };
      });
    return {
      registryUrl: loaded.url,
      templates,
      fromCache: loaded.fromCache,
      stale: loaded.stale,
      fetchedAt: loaded.fetchedAt,
    };
  }

  private async fetchTemplateSource(sourceUrl: string): Promise<string> {
    const url = parseHttpUrl(sourceUrl);
    if (!url) {
      throw registryError(
        'DOC_TEMPLATE_REGISTRY_INVALID_TEMPLATE',
        `远程模板地址必须是 http(s) URL：${sourceUrl}`
      );
    }
    const text = await this.fetchText(sourceUrl, '远程模板源');
    if (Buffer.byteLength(text, 'utf8') > this.maxTemplateBytes) {
      throw registryError(
        'DOC_TEMPLATE_REGISTRY_INVALID_TEMPLATE',
        `远程模板源超过大小上限（${this.maxTemplateBytes} 字节）`
      );
    }
    return text;
  }

  /**
   * 安装（或更新）远程模板：拉取/校验源码 → 写入受管目录 → 注册到引擎。
   * 重名内置模板拒绝；未知模板名结构化报错。
   */
  async install(
    name: string,
    options: { refresh?: boolean } = {}
  ): Promise<TemplateMeta> {
    const loaded = await this.loadManifest({ refresh: options.refresh });
    const entry = loaded.manifest.templates.find((t) => t.name === name);
    if (!entry) {
      throw registryError(
        'DOC_TEMPLATE_REGISTRY_TEMPLATE_NOT_FOUND',
        `远程模板注册表中不存在模板：${name}`
      );
    }
    if (BUILTIN_TEMPLATES.some((t) => t.name === entry.name)) {
      throw registryError(
        'DOC_TEMPLATE_NAME_CONFLICT',
        `远程模板名与内置模板冲突：${entry.name}`
      );
    }
    let source: string;
    if (entry.content !== undefined) {
      source = entry.content;
      if (Buffer.byteLength(source, 'utf8') > this.maxTemplateBytes) {
        throw registryError(
          'DOC_TEMPLATE_REGISTRY_INVALID_TEMPLATE',
          `远程模板源超过大小上限（${this.maxTemplateBytes} 字节）`
        );
      }
    } else if (entry.url) {
      let resolvedUrl: string;
      try {
        resolvedUrl = new URL(entry.url, loaded.url).toString();
      } catch {
        // @ignore-catch — 相对地址无法解析按结构化错误处理
        throw registryError(
          'DOC_TEMPLATE_REGISTRY_INVALID_TEMPLATE',
          `远程模板地址无效：${entry.url}`
        );
      }
      source = await this.fetchTemplateSource(resolvedUrl);
    } else {
      throw registryError(
        'DOC_TEMPLATE_REGISTRY_INVALID_TEMPLATE',
        `远程模板 ${entry.name} 缺少 content/url`
      );
    }
    if (!source.trim()) {
      throw registryError(
        'DOC_TEMPLATE_REGISTRY_INVALID_TEMPLATE',
        `远程模板 ${entry.name} 内容为空`
      );
    }
    if (entry.sha256) {
      const actual = createHash('sha256').update(source, 'utf8').digest('hex');
      if (actual !== entry.sha256) {
        throw registryError(
          'DOC_TEMPLATE_CHECKSUM_MISMATCH',
          `远程模板 ${entry.name} 校验和不匹配`
        );
      }
    }
    try {
      // precompile 同步解析语法（compile 可能延迟到首次调用才报错）
      Handlebars.precompile(source);
    } catch (err) {
      throw registryError(
        'DOC_TEMPLATE_REGISTRY_INVALID_TEMPLATE',
        `远程模板 ${entry.name} Handlebars 语法无效：${err instanceof Error ? err.message : String(err)}`
      );
    }
    const meta: TemplateMeta = {
      name: entry.name,
      displayName: entry.displayName?.trim() || entry.name,
      path: '',
      outputFormat: entry.outputFormat ?? 'docx',
      description: entry.description ?? '',
      tags: entry.tags ?? [],
      version: entry.version ?? '0.0.0',
      author: entry.author ?? 'remote',
      ...(entry.previewImage ? { previewImage: entry.previewImage } : {}),
    };
    const installedMeta = writeInstalledTemplate(
      this.options.rootDir,
      meta,
      source,
      loaded.url
    );
    this.engine.registerTemplate(installedMeta);
    logger.info('远程模板已安装', {
      template: installedMeta.name,
      registryUrl: loaded.url,
    });
    return installedMeta;
  }

  /**
   * 卸载已安装的远程模板：删除受管目录源码与索引记录，并从引擎取消注册。
   * 内置模板不可卸载；未安装的模板结构化报错（不静默成功）。
   */
  uninstall(name: string): { name: string } {
    const normalized = name.trim();
    if (!isValidTemplateName(normalized)) {
      throw registryError(
        'DOC_TEMPLATE_REGISTRY_INVALID_TEMPLATE',
        `非法模板名：${name}`
      );
    }
    if (BUILTIN_TEMPLATES.some((t) => t.name === normalized)) {
      throw registryError(
        'DOC_TEMPLATE_NAME_CONFLICT',
        `内置模板不可卸载：${normalized}`
      );
    }
    if (!removeInstalledTemplate(this.options.rootDir, normalized)) {
      throw registryError(
        'DOC_TEMPLATE_NOT_INSTALLED',
        `远程模板尚未安装：${normalized}`
      );
    }
    this.engine.unregisterTemplate(normalized);
    logger.info('远程模板已卸载', { template: normalized });
    return { name: normalized };
  }
}
