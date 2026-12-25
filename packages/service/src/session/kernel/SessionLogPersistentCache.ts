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
const CACHE_VERSION = 1;
const DEFAULT_MEMORY_LIMIT = 128;
const DEFAULT_MAX_TOTAL_BYTES = 128 * 1024 * 1024;
const DEFAULT_COMPRESS_THRESHOLD_BYTES = 64 * 1024;

export interface SessionLogPersistentCacheOptions {
  maxMemory?: number;
  /** 缓存目录总容量上限（派生缓存，超限清理最旧文件） */
  maxTotalBytes?: number;
  /** 序列化内容超过阈值时 gzip 落盘 */
  compressThresholdBytes?: number;
}

interface Envelope<T> {
  version: number;
  identity: SessionLogProjectionIdentity;
  checksum: string;
  value: T;
}

function checksumOf(payload: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex');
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
    { version: string; value: T }
  >();
  private readonly maxMemory: number;
  private readonly maxTotalBytes: number;
  private readonly compressThresholdBytes: number;

  constructor(
    private readonly rootDir: string,
    options: SessionLogPersistentCacheOptions = {}
  ) {
    this.maxMemory = options.maxMemory ?? DEFAULT_MEMORY_LIMIT;
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    this.compressThresholdBytes =
      options.compressThresholdBytes ?? DEFAULT_COMPRESS_THRESHOLD_BYTES;
  }

  private basePath(
    kind: string,
    identity: SessionLogProjectionIdentity
  ): string {
    return join(
      this.rootDir,
      `${safePart(identity.sessionId)}.${safePart(kind)}.v${CACHE_VERSION}.json`
    );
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
        this.remember(key, version, parsed.value as T);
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
    this.remember(`${kind}:${identity.sessionId}`, version, value);
    const envelope: Envelope<T> = {
      version: CACHE_VERSION,
      identity,
      checksum: checksumOf({ identity, value }),
      value,
    };
    const base = this.basePath(kind, identity);
    const json = JSON.stringify(envelope);
    const compressed = Buffer.byteLength(json, 'utf8') >= this.compressThresholdBytes;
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
    if (this.maxTotalBytes > 0) {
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

  /** 超容量时按 mtime 清理最旧缓存文件（至少保留最新一个） */
  async prune(): Promise<void> {
    try {
      const names = await readdir(this.rootDir);
      const files: Array<{ path: string; mtimeMs: number; size: number }> = [];
      for (const name of names) {
        if (!name.endsWith('.json') && !name.endsWith('.json.gz')) continue;
        const filePath = join(this.rootDir, name);
        try {
          const st = await stat(filePath);
          if (st.isFile()) {
            files.push({ path: filePath, mtimeMs: st.mtimeMs, size: st.size });
          }
        } catch (err) {
          logger.debug('持久化投影缓存 stat 失败，跳过', {
            file: name,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      let total = files.reduce((sum, f) => sum + f.size, 0);
      if (total <= this.maxTotalBytes) return;
      files.sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));
      for (const file of files) {
        if (total <= this.maxTotalBytes || files.length <= 1) break;
        await unlink(file.path);
        total -= file.size;
      }
    } catch (err) {
      logger.warn('持久化投影缓存清理失败', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private remember(key: string, version: string, value: T): void {
    this.memory.delete(key);
    this.memory.set(key, { version, value });
    while (this.memory.size > this.maxMemory) {
      const oldest = this.memory.keys().next().value;
      if (oldest === undefined) break;
      this.memory.delete(oldest);
    }
  }
}
