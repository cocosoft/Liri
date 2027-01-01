import { createHash } from 'node:crypto';
import {
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { getLogger } from '@openliri/infra/monitoring';
import type { SessionLogProjectionIdentity } from './SessionLogProjectionCache';

const logger = getLogger('session:kernel:persistent-projection-cache');
const CACHE_VERSION = 4;
const DEFAULT_MEMORY_LIMIT = 32;
const DEFAULT_MAX_TOTAL_BYTES = 128 * 1024 * 1024;
const DEFAULT_COMPRESS_THRESHOLD_BYTES = 64 * 1024;
const DEFAULT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export interface SessionLogPersistentCacheOptions {
  maxMemory?: number;
  /** 缓存目录总容量上限（派生缓存，超限清理最旧文件） */
  maxTotalBytes?: number;
  /** 序列化内容超过阈值时 gzip 落盘 */
  compressThresholdBytes?: number;
  /** 派生缓存最大存活时间（默认 30 天，超期清理） */
  maxAgeMs?: number;
  /** #2850：set 后触发 prune 的最小间隔（默认 30s，避免每次写入全目录扫描） */
  pruneIntervalMs?: number;
}

interface Envelope<T> {
  version: number;
  identity: SessionLogProjectionIdentity;
  checksum: string;
  value: T;
}

function checksumOf(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function safePart(value: string): string {
  return encodeURIComponent(value).replace(/%/g, '_');
}

/**
 * 跨重启持久化投影缓存（2026-12-25）：
 * - 身份 = sessionId + kind + generation:lastSeq:eventCount；
 * - checksum + version 校验，损坏/不匹配按未命中处理；
 * - 大值 gzip 压缩落盘；总容量超限清理最旧文件；
 * - 缓存只是派生层，删除/损坏均可重建，绝不改变事实源。
 */
export class SessionLogPersistentCache<T> {
  private readonly memory = new Map<
    string,
    { version: string; value: T; fileName: string }
  >();
  private readonly maxMemory: number;
  private readonly maxTotalBytes: number;
  private readonly compressThresholdBytes: number;
  private readonly maxAgeMs: number;
  private readonly pruneIntervalMs: number;
  private lastPruneAt = 0;

  constructor(
    private readonly rootDir: string,
    options: SessionLogPersistentCacheOptions = {}
  ) {
    this.maxMemory = options.maxMemory ?? DEFAULT_MEMORY_LIMIT;
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    this.compressThresholdBytes =
      options.compressThresholdBytes ?? DEFAULT_COMPRESS_THRESHOLD_BYTES;
    this.maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    this.pruneIntervalMs = options.pruneIntervalMs ?? 30_000;
  }

  private fileNameOf(
    kind: string,
    identity: SessionLogProjectionIdentity
  ): string {
    return `${safePart(identity.sessionId)}.${safePart(kind)}.v${CACHE_VERSION}.json`;
  }

  private basePath(
    kind: string,
    identity: SessionLogProjectionIdentity
  ): string {
    return join(this.rootDir, this.fileNameOf(kind, identity));
  }

  private versionOf(identity: SessionLogProjectionIdentity): string {
    return `${identity.generation}:${identity.lastSeq}:${identity.eventCount}`;
  }

  async get(
    kind: string,
    identity: SessionLogProjectionIdentity
  ): Promise<T | undefined> {
    const key = `${kind}:${identity.sessionId}`;
    const version = this.versionOf(identity);
    const mem = this.memory.get(key);
    if (mem && mem.version === version) return mem.value;
    const fileName = this.fileNameOf(kind, identity);
    const base = this.basePath(kind, identity);
    const candidates: Array<{ path: string; compressed: boolean }> = [
      { path: `${base}.gz`, compressed: true },
      { path: base, compressed: false },
    ];
    for (const candidate of candidates) {
      try {
        const raw = await readFile(candidate.path);
        const json = candidate.compressed
          ? gunzipSync(raw).toString('utf8')
          : raw.toString('utf8');
        const parsed = JSON.parse(json) as Partial<Envelope<T>>;
        if (
          parsed.version !== CACHE_VERSION ||
          !parsed.identity ||
          this.versionOf(parsed.identity) !== version ||
          parsed.identity.sessionId !== identity.sessionId
        ) {
          return undefined;
        }
        const expected = checksumOf({
          identity: parsed.identity,
          value: parsed.value,
        });
        if (expected !== parsed.checksum) {
          logger.warn('持久化投影缓存校验失败，按未命中重建', {
            kind,
            sessionId: identity.sessionId,
          });
          return undefined;
        }
        this.remember(key, version, parsed.value as T, fileName);
        return parsed.value;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') continue;
        logger.warn('持久化投影缓存读取失败，按未命中重建', {
          kind,
          sessionId: identity.sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
        return undefined;
      }
    }
    return undefined;
  }

  async set(
    kind: string,
    identity: SessionLogProjectionIdentity,
    value: T
  ): Promise<void> {
    const version = this.versionOf(identity);
    const fileName = this.fileNameOf(kind, identity);
    this.remember(`${kind}:${identity.sessionId}`, version, value, fileName);
    const base = this.basePath(kind, identity);
    // #2850：identity/value 各序列化一次，同时复用生成 checksum 与写入 envelope
    const identityJson = JSON.stringify(identity);
    const valueJson = JSON.stringify(value);
    const checksum =
      valueJson === undefined
        ? checksumOf({ identity, value })
        : createHash('sha256')
            .update(`{"identity":${identityJson},"value":${valueJson}}`)
            .digest('hex');
    const json =
      valueJson === undefined
        ? JSON.stringify({ version: CACHE_VERSION, identity, checksum, value })
        : `{"version":${CACHE_VERSION},"identity":${identityJson},"checksum":${JSON.stringify(checksum)},"value":${valueJson}}`;
    const compressed =
      Buffer.byteLength(json, 'utf8') >= this.compressThresholdBytes;
    const target = compressed ? `${base}.gz` : base;
    const alternate = compressed ? base : `${base}.gz`;
    const temp = `${target}.${process.pid}.${Date.now()}.${Math.random()
      .toString(36)
      .slice(2)}.tmp`;
    try {
      await mkdir(this.rootDir, { recursive: true });
      await writeFile(
        temp,
        compressed ? gzipSync(Buffer.from(json, 'utf8')) : json,
        compressed ? undefined : 'utf8'
      );
      try {
        await rename(temp, target);
      } catch {
        // @ignore-catch — Windows 目标存在时 rename 可能失败，退化为覆盖写
        await unlink(target).catch(() => {});
        await rename(temp, target);
      }
      await unlink(alternate).catch(() => {});
    } catch (err) {
      await unlink(temp).catch(() => {});
      logger.warn('持久化投影缓存写入失败（不影响读请求）', {
        kind,
        sessionId: identity.sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    // #2850：prune 按时间节流，连续写入不每次都全目录 readdir/stat
    if (
      this.maxTotalBytes > 0 &&
      Date.now() - this.lastPruneAt >= this.pruneIntervalMs
    ) {
      this.lastPruneAt = Date.now();
      await this.prune();
    }
  }

  /** 会话删除时清理该会话的全部派生缓存（内存 + 磁盘），不影响其他会话 */
  async removeSession(sessionId: string): Promise<void> {
    const suffix = `:${sessionId}`;
    for (const key of [...this.memory.keys()]) {
      if (key.endsWith(suffix)) this.memory.delete(key);
    }
    const prefix = `${safePart(sessionId)}.`;
    try {
      const names = await readdir(this.rootDir);
      for (const name of names) {
        if (!name.startsWith(prefix)) continue;
        if (!name.endsWith('.json') && !name.endsWith('.json.gz')) continue;
        await unlink(join(this.rootDir, name)).catch((err) => {
          logger.warn('持久化投影缓存删除失败', {
            sessionId,
            file: name,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn('持久化投影缓存清理会话失败', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /** 按存活时间清理过期缓存，并超容量按 mtime 清理最旧文件（至少保留最新一个） */
  async prune(options: { maxAgeMs?: number } = {}): Promise<void> {
    this.lastPruneAt = Date.now();
    try {
      const maxAgeMs = options.maxAgeMs ?? this.maxAgeMs;
      const names = await readdir(this.rootDir);
      const files: Array<{
        name: string;
        path: string;
        mtimeMs: number;
        size: number;
      }> = [];
      const now = Date.now();
      for (const name of names) {
        if (!name.endsWith('.json') && !name.endsWith('.json.gz')) continue;
        const filePath = join(this.rootDir, name);
        try {
          const st = await stat(filePath);
          if (!st.isFile()) continue;
          if (maxAgeMs > 0 && now - st.mtimeMs > maxAgeMs) {
            await unlink(filePath);
            this.forgetByFileName(name);
            continue;
          }
          files.push({
            name,
            path: filePath,
            mtimeMs: st.mtimeMs,
            size: st.size,
          });
        } catch (err) {
          logger.debug('持久化投影缓存 stat 失败，跳过', {
            file: name,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      let total = files.reduce((sum, f) => sum + f.size, 0);
      if (total <= this.maxTotalBytes) return;
      files.sort(
        (a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path)
      );
      let remaining = files.length;
      for (const file of files) {
        // #2884：按剩余数量递减判断，至少保留最新一个文件（即使其单文件超限）
        if (total <= this.maxTotalBytes || remaining <= 1) break;
        await unlink(file.path);
        this.forgetByFileName(file.name);
        total -= file.size;
        remaining -= 1;
      }
    } catch (err) {
      logger.warn('持久化投影缓存清理失败', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private forgetByFileName(name: string): void {
    for (const [key, entry] of this.memory) {
      if (entry.fileName === name || `${entry.fileName}.gz` === name) {
        this.memory.delete(key);
      }
    }
  }

  private remember(
    key: string,
    version: string,
    value: T,
    fileName: string
  ): void {
    this.memory.delete(key);
    this.memory.set(key, { version, value, fileName });
    while (this.memory.size > this.maxMemory) {
      const oldest = this.memory.keys().next().value;
      if (oldest === undefined) break;
      this.memory.delete(oldest);
    }
  }
}
