import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getLogger } from '@openliri/infra/monitoring';
import type { SessionLogProjectionIdentity } from './SessionLogProjectionCache';

const logger = getLogger('session:kernel:persistent-projection-cache');
const CACHE_VERSION = 1;
const MEMORY_LIMIT = 128;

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
 * - 缓存只是派生层，删除/损坏均可重建，绝不改变事实源。
 */
export class SessionLogPersistentCache<T> {
  private readonly memory = new Map<
    string,
    { version: string; value: T }
  >();

  constructor(
    private readonly rootDir: string,
    private readonly maxMemory = MEMORY_LIMIT
  ) {}

  private filePath(kind: string, identity: SessionLogProjectionIdentity): string {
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
    try {
      const raw = await readFile(this.filePath(kind, identity), 'utf8');
      const parsed = JSON.parse(raw) as Partial<Envelope<T>>;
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
      if (code !== 'ENOENT') {
        logger.warn('持久化投影缓存读取失败，按未命中重建', {
          kind,
          sessionId: identity.sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return undefined;
    }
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
    const target = this.filePath(kind, identity);
    const temp = `${target}.${process.pid}.${Date.now()}.${Math.random()
      .toString(36)
      .slice(2)}.tmp`;
    try {
      await mkdir(this.rootDir, { recursive: true });
      await writeFile(temp, JSON.stringify(envelope), 'utf8');
      try {
        await rename(temp, target);
      } catch {
        // @ignore-catch — Windows 目标存在时 rename 可能失败，退化为覆盖写
        await unlink(target).catch(() => {});
        await rename(temp, target);
      }
    } catch (err) {
      await unlink(temp).catch(() => {});
      logger.warn('持久化投影缓存写入失败（不影响读请求）', {
        kind,
        sessionId: identity.sessionId,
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
