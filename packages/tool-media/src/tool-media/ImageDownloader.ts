/**
 * ImageDownloader — URL 图片下载服务
 *
 * 功能链路：SSRF 检查 → DNS rebinding 防护 → 下载 → 缓存 → MIME 校验
 * 对标 Hermes vision_tools.py 的 _download_image() + _ssrf_redirect_guard()
 */

import { getLogger } from '@openliri/infra/monitoring';
import { configManager } from '@openliri/infra/config';
import { buildUserAgent } from '@openliri/infra/constants';
import { handleError } from '@openliri/infra/error/handleError';
import { resolveCacheDir } from '@openliri/infra/environment';
import {
  withRetry,
  DEFAULT_RETRY_CONFIG,
} from '@openliri/infra/utils/withRetry';
import { checkSsrf, describeSsrfBlock } from '@openliri/tool-web';
import { imageFormatDetector } from '@openliri/infra/media/image/ImageFormatDetector';
import * as crypto from 'crypto';
import * as dns from 'dns';
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { fileURLToPath } from 'node:url';

const logger = getLogger('tool-media:ImageDownloader');

/** 从环境变量读取配置，不存在时使用默认值 */
function envInt(key: string, fallback: number): number {
  const raw = configManager.env(key);
  if (raw === undefined || raw === '') return fallback;
  const parsed = parseInt(raw, 10);
  return Number.isNaN(parsed) || parsed <= 0 ? fallback : parsed;
}

function envStr(key: string, fallback: string): string {
  return configManager.env(key)?.trim() || fallback;
}

/** 默认最大下载大小（50MB），可通过 IMAGE_DOWNLOAD_MAX_SIZE_MB 覆盖 */
const DEFAULT_MAX_SIZE = envInt('IMAGE_DOWNLOAD_MAX_SIZE_MB', 50) * 1024 * 1024;

/** 默认重试次数，可通过 IMAGE_DOWNLOAD_MAX_RETRIES 覆盖 */
const DEFAULT_MAX_RETRIES = envInt(
  'IMAGE_DOWNLOAD_MAX_RETRIES',
  DEFAULT_RETRY_CONFIG.maxRetries
);

/** 默认重试退避基准（ms），可通过 IMAGE_DOWNLOAD_RETRY_DELAY_MS 覆盖 */
const DEFAULT_RETRY_DELAY_MS = envInt('IMAGE_DOWNLOAD_RETRY_DELAY_MS', 2000);

/**
 * 默认缓存 TTL（ms），可通过 IMAGE_DOWNLOAD_CACHE_TTL_MS 覆盖。
 * B5-2㊽ 按域消歧：原 `DEFAULT_CACHE_TTL_MS` 与 plugins/marketplace 的市场缓存 TTL 异值异域，
 * 按 chat 域职责正名（本处为图片下载缓存 24h）。
 */
const IMAGE_DOWNLOAD_CACHE_TTL_MS = envInt(
  'IMAGE_DOWNLOAD_CACHE_TTL_MS',
  24 * 60 * 60 * 1000
);

/** 缓存子目录，可通过 IMAGE_DOWNLOAD_CACHE_DIR 覆盖 */
const CACHE_SUBDIR = envStr('IMAGE_DOWNLOAD_CACHE_DIR', 'vision');

/** 下载结果 */
export interface ImageDownloadResult {
  traceId: string;
  localPath: string;
  mimeType: string;
  size: number;
  fromCache: boolean;
}

/** 下载配置 */
export interface ImageDownloadConfig {
  maxSize?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  cacheTtlMs?: number;
}

/** DNS rebinding 判定输入（Issue #1314） */
export interface DnsRebindingCheckInput {
  originalHostname: string;
  originalIps: readonly string[];
  finalHostname: string;
  finalIps: readonly string[];
}

/**
 * 是否疑似 DNS rebinding。
 *
 * 仅在**同主机**（大小写不敏感）且前后两次解析 IP 列表非空且完全无交集时判定为疑似；
 * 跨主机重定向（CDN/签名 URL）由 `checkSsrf(finalUrl)` 校验最终地址，不在此处误判。
 */
export function isDnsRebindingSuspected(
  input: DnsRebindingCheckInput
): boolean {
  if (
    input.originalHostname.toLowerCase() !== input.finalHostname.toLowerCase()
  ) {
    return false;
  }
  if (input.originalIps.length === 0 || input.finalIps.length === 0) {
    return false;
  }
  return !input.originalIps.some((ip) => input.finalIps.includes(ip));
}

export class ImageDownloader {
  private config: ImageDownloadConfig;

  /** 并发控制：同一 URL 同时触发两次下载时，第二个请求等待第一个完成 */
  private pendingRequests = new Map<string, Promise<ImageDownloadResult>>();

  constructor(config: ImageDownloadConfig = {}) {
    this.config = {
      maxSize: config.maxSize ?? DEFAULT_MAX_SIZE,
      maxRetries: config.maxRetries ?? DEFAULT_MAX_RETRIES,
      retryDelayMs: config.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
      cacheTtlMs: config.cacheTtlMs ?? IMAGE_DOWNLOAD_CACHE_TTL_MS,
    };
  }

  /**
   * 下载图片到本地缓存
   * @param url 图片 URL（支持 http/https/data/file）
   * @param traceId 链路追踪 ID（可选，不传则自动生成）
   */
  async download(url: string, traceId?: string): Promise<ImageDownloadResult> {
    const tid = traceId ?? crypto.randomUUID();

    logger.info('开始下载图片', { traceId: tid, url });

    // 处理 data: URI
    if (url.startsWith('data:')) {
      return this.handleDataUri(url, tid);
    }

    // 处理 file:// URI
    if (url.startsWith('file://')) {
      return this.handleFileUri(url, tid);
    }

    // 并发控制：同一 URL 同时触发两次下载时，第二个请求等待第一个完成
    const pending = this.pendingRequests.get(url);
    if (pending) {
      logger.info('复用进行中的下载请求', { traceId: tid, url });
      // #2439：复用结果时返回调用方自己的 traceId
      const shared = await pending;
      return shared.traceId === tid ? shared : { ...shared, traceId: tid };
    }

    const downloadPromise = this.handleHttpDownload(url, tid);
    this.pendingRequests.set(url, downloadPromise);

    try {
      const result = await downloadPromise;
      return result;
    } finally {
      this.pendingRequests.delete(url);
    }
  }

  /**
   * 处理 data: URI
   */
  private handleDataUri(url: string, traceId: string): ImageDownloadResult {
    const match = url.match(/^data:([^;]+);base64,(.+)$/);
    if (!match) {
      throw new Error(`Invalid data URI: ${url.substring(0, 50)}...`);
    }

    const base64Data = match[2];
    const estimatedSize = Math.ceil((base64Data.length * 3) / 4);
    if (estimatedSize > this.config.maxSize!) {
      throw new Error(
        `图片过大（${(estimatedSize / 1024 / 1024).toFixed(1)}MB），上限 ${(this.config.maxSize! / 1024 / 1024).toFixed(0)}MB`
      );
    }
    const buffer = Buffer.from(base64Data, 'base64');
    if (buffer.length > this.config.maxSize!) {
      throw new Error(
        `图片过大（${(buffer.length / 1024 / 1024).toFixed(1)}MB），上限 ${(this.config.maxSize! / 1024 / 1024).toFixed(0)}MB`
      );
    }

    // Issue #1320：与 HTTP 路径同口径做 magic bytes 校验，MIME 以实际检测结果为准
    const formatResult = imageFormatDetector.detectFormat(buffer);
    if (!formatResult) {
      throw new Error('下载内容不是有效的图片格式');
    }
    const mimeType = formatResult.mimeType;

    const cachePath = this.getCachePath(url, mimeType);
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, buffer);

    logger.info('data: URI 已写入缓存', {
      traceId,
      size: buffer.length,
      mimeType,
      cachePath,
    });

    return {
      traceId,
      localPath: cachePath,
      mimeType,
      size: buffer.length,
      fromCache: false,
    };
  }

  /**
   * 处理 file:// URI
   */
  private handleFileUri(url: string, traceId: string): ImageDownloadResult {
    // Issue #1326：使用标准 fileURLToPath 解析（跨平台处理盘符/UNC/百分号编码/中文路径）
    let filePath: string;
    try {
      filePath = fileURLToPath(url);
    } catch {
      throw new Error(`Invalid file URI: ${url}`);
    }

    if (!fs.existsSync(filePath)) {
      throw new Error(`File not found: ${filePath}`);
    }

    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      throw new Error(`Not a regular file: ${filePath}`);
    }
    if (stat.size > this.config.maxSize!) {
      throw new Error(
        `图片过大（${(stat.size / 1024 / 1024).toFixed(1)}MB），上限 ${(this.config.maxSize! / 1024 / 1024).toFixed(0)}MB`
      );
    }

    const buffer = fs.readFileSync(filePath);
    if (buffer.length > this.config.maxSize!) {
      throw new Error(
        `图片过大（${(buffer.length / 1024 / 1024).toFixed(1)}MB），上限 ${(this.config.maxSize! / 1024 / 1024).toFixed(0)}MB`
      );
    }

    const formatResult = imageFormatDetector.detectFormat(buffer);
    if (!formatResult) {
      throw new Error('下载内容不是有效的图片格式');
    }
    const mimeType = formatResult.mimeType;

    logger.info('file:// URI 已读取', {
      traceId,
      size: stat.size,
      mimeType,
      filePath,
    });

    return {
      traceId,
      localPath: filePath,
      mimeType,
      size: stat.size,
      fromCache: false,
    };
  }

  /**
   * HTTP/HTTPS 下载（含 SSRF 检查、DNS rebinding 防护、重试、缓存）
   */
  private async handleHttpDownload(
    url: string,
    traceId: string
  ): Promise<ImageDownloadResult> {
    // 1. SSRF 检查
    const ssrfResult = await checkSsrf(url);
    if (ssrfResult.blocked) {
      logger.warn('SSRF 拦截', { traceId, url, reason: ssrfResult.reason });
      throw new Error(describeSsrfBlock(ssrfResult, '该图片地址'));
    }

    // 2. DNS rebinding 防护：下载前解析
    const hostname = new URL(url).hostname;
    const preResolve = await this.resolveHostname(hostname);

    // 3. 检查缓存
    const cached = this.checkCache(url, traceId);
    if (cached) {
      logger.info('缓存命中', { traceId, url, cachePath: cached.localPath });
      return cached;
    }

    // 4. 下载（使用 withRetry 标准重试）
    return withRetry(() => this.downloadOnce(url, traceId, preResolve), {
      maxRetries: this.config.maxRetries! - 1,
      initialDelayMs: this.config.retryDelayMs,
    });
  }

  /**
   * 单次下载尝试
   */
  private async downloadOnce(
    url: string,
    traceId: string,
    preResolve: string[]
  ): Promise<ImageDownloadResult> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);

    try {
      // #2338：手动逐跳跟随重定向，每一跳先做 SSRF/DNS 校验再发请求（禁止 fetch 自动 follow）
      let currentUrl = url;
      let currentPreResolve = preResolve;
      const MAX_REDIRECTS = 5;
      let response: Response;
      for (let hop = 0; ; hop += 1) {
        response = await fetch(currentUrl, {
          signal: controller.signal,
          redirect: 'manual',
          headers: {
            Accept: 'image/*',
            'User-Agent': buildUserAgent('ImageDownloader'),
          },
        });
        if (![301, 302, 303, 307, 308].includes(response.status)) break;
        if (hop >= MAX_REDIRECTS) {
          throw new Error(`重定向次数过多（超过 ${MAX_REDIRECTS} 跳）`);
        }
        const location = response.headers.get('location');
        if (!location) {
          throw new Error('重定向响应缺少 Location');
        }
        const nextUrl = new URL(location, currentUrl).toString();
        if (!/^https?:/i.test(nextUrl)) {
          throw new Error('重定向目标协议不被允许');
        }
        const nextSsrf = await checkSsrf(nextUrl);
        if (nextSsrf.blocked) {
          throw new Error(`重定向目标被 SSRF 拦截：${nextSsrf.reason}`);
        }
        const nextHostname = new URL(nextUrl).hostname;
        const nextResolve = await this.resolveHostname(nextHostname);
        if (
          isDnsRebindingSuspected({
            originalHostname: new URL(currentUrl).hostname,
            originalIps: currentPreResolve,
            finalHostname: nextHostname,
            finalIps: nextResolve,
          })
        ) {
          throw new Error('DNS 解析异常，下载被拦截（DNS rebinding 检测）');
        }
        logger.info('重定向跳 SSRF 检查通过', {
          traceId,
          fromUrl: currentUrl,
          toUrl: nextUrl,
        });
        currentUrl = nextUrl;
        currentPreResolve = nextResolve;
      }

      // #2378：保留超时计时器直到响应体读取完成（finally 中统一清理）
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      // Content-Length 预检
      const contentLength = response.headers.get('content-length');
      if (contentLength) {
        const size = parseInt(contentLength, 10);
        if (size > this.config.maxSize!) {
          throw new Error(
            `图片过大（${(size / 1024 / 1024).toFixed(1)}MB），上限 ${(this.config.maxSize! / 1024 / 1024).toFixed(0)}MB`
          );
        }
      }

      // 下载到内存
      const arrayBuffer = await response.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);

      if (buffer.length > this.config.maxSize!) {
        throw new Error(
          `图片过大（${(buffer.length / 1024 / 1024).toFixed(1)}MB），上限 ${(this.config.maxSize! / 1024 / 1024).toFixed(0)}MB`
        );
      }

      // MIME 校验（magic bytes）
      const formatResult = imageFormatDetector.detectFormat(buffer);
      if (!formatResult) {
        throw new Error('下载内容不是有效的图片格式');
      }
      const mimeType = formatResult.mimeType;

      // 写入缓存
      const cachePath = this.getCachePath(url, mimeType);
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      fs.writeFileSync(cachePath, buffer);

      logger.info('图片下载完成', {
        traceId,
        url,
        size: buffer.length,
        mimeType,
        cachePath,
      });

      return {
        traceId,
        localPath: cachePath,
        mimeType,
        size: buffer.length,
        fromCache: false,
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * 检查缓存
   */
  private checkCache(url: string, traceId: string): ImageDownloadResult | null {
    const cacheDir = path.join(resolveCacheDir(), CACHE_SUBDIR);
    const hash = createHash('sha256').update(url).digest('hex');

    // 查找匹配的缓存文件（不关心扩展名）
    if (!fs.existsSync(cacheDir)) {
      return null;
    }

    const files = fs.readdirSync(cacheDir);
    const cachedFile = files.find((f) => f.startsWith(hash));

    if (!cachedFile) {
      return null;
    }

    const cachePath = path.join(cacheDir, cachedFile);

    // 检查缓存是否过期
    const stat = fs.statSync(cachePath);
    if (!stat.isFile()) return null;
    const age = Date.now() - stat.mtimeMs;
    if (age > this.config.cacheTtlMs!) {
      logger.info('缓存已过期，重新下载', {
        url,
        age: `${(age / 1000 / 60).toFixed(0)}min`,
      });
      this.discardCacheFile(cachePath);
      return null;
    }

    // Issue #1392：缓存文件必须满足当前 maxSize 且是有效图片，否则删除并重新下载
    if (stat.size > this.config.maxSize!) {
      logger.warn('缓存文件超过大小上限，删除并重新下载', {
        url,
        cachePath,
        size: stat.size,
        maxSize: this.config.maxSize,
      });
      this.discardCacheFile(cachePath);
      return null;
    }

    const buffer = fs.readFileSync(cachePath);
    if (buffer.length > this.config.maxSize!) {
      logger.warn('缓存文件超过大小上限，删除并重新下载', {
        url,
        cachePath,
        size: buffer.length,
        maxSize: this.config.maxSize,
      });
      this.discardCacheFile(cachePath);
      return null;
    }

    const formatResult = imageFormatDetector.detectFormat(buffer);
    if (!formatResult) {
      logger.warn('缓存文件损坏或不是有效图片，删除并重新下载', {
        url,
        cachePath,
      });
      this.discardCacheFile(cachePath);
      return null;
    }
    const mimeType = formatResult.mimeType;

    return {
      // Issue #1456：沿用调用方 traceId，保证缓存命中与日志/上游链路一致
      traceId,
      localPath: cachePath,
      mimeType,
      size: stat.size,
      fromCache: true,
    };
  }

  /** 删除无效缓存文件（失败仅告警，不影响重新下载流程） */
  private discardCacheFile(cachePath: string): void {
    try {
      fs.unlinkSync(cachePath);
    } catch (err) {
      logger.warn('缓存文件删除失败', {
        cachePath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * 获取缓存文件路径
   */
  private getCachePath(url: string, mimeType: string): string {
    const cacheDir = path.join(resolveCacheDir(), CACHE_SUBDIR);
    const hash = createHash('sha256').update(url).digest('hex');
    // Issue #1320：扩展名仅保留安全字符，避免用户可控 MIME 引入分隔符/.. 逃出缓存目录
    const ext =
      (mimeType.split('/')[1] || 'bin')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '') || 'bin';
    return path.join(cacheDir, `${hash}.${ext}`);
  }

  /**
   * DNS 解析（用于 DNS rebinding 防护）
   */
  private async resolveHostname(hostname: string): Promise<string[]> {
    try {
      return await dns.promises.resolve4(hostname);
    } catch {
      return [];
    }
  }
}

/** 全局单例 */
export const imageDownloader = new ImageDownloader();
