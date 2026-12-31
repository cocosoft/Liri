/**
 * 每会话版本化投影快照（T6）。
 *
 * 快照是**可删除重建**的派生缓存，不改变事件事实源；带 sessionId、
 * formatGeneration、lastSeq、sizeBytes、eventCount、checksum 身份校验，
 * 损坏/不匹配时按该会话缓存不可用处理并回退事件重建。
 */
import fs from 'fs/promises';
import path from 'path';
import { createHash, randomUUID } from 'crypto';
import { getLogger } from '@openliri/infra/monitoring';
import type { SessionProjectionSnapshot } from './SessionProjectionCache';
import { KERNEL_METRIC, kernelMetrics } from './SessionKernelMetrics';
import { syncDirectoryBestEffort } from './DurableDirectory';

const logger = getLogger('session:kernel:projection-snapshot');

const KERNEL_PROJECTION_SNAPSHOT_FILE = '.projection.v1.json';
const KERNEL_PROJECTION_META_FILE = '.projection.meta.v1.json';

export interface ProjectionSnapshotIdentity {
  formatGeneration: number;
  lastSeq: number;
  sizeBytes: number;
}

export interface LoadedProjectionSnapshot {
  snapshot: SessionProjectionSnapshot;
  eventCount: number;
}

interface StoredProjectionSnapshot extends ProjectionSnapshotIdentity {
  version: 1;
  sessionId: string;
  eventCount: number;
  checksum: string;
  snapshot: SessionProjectionSnapshot;
}

export function validateStoredProjectionSnapshot(
  raw: string,
  sessionId: string
): boolean {
  try {
    const parsed = JSON.parse(raw) as Partial<StoredProjectionSnapshot>;
    return (
      parsed.version === 1 &&
      parsed.sessionId === sessionId &&
      parsed.snapshot !== undefined &&
      parsed.snapshot !== null &&
      typeof parsed.checksum === 'string' &&
      parsed.checksum === snapshotChecksum(parsed.snapshot)
    );
  } catch {
    // @ignore-catch — 校验函数以 false 表达损坏，不向调用方抛解析异常
    return false;
  }
}

export function snapshotPathForSession(
  rootDir: string,
  sessionId: string
): string {
  return path.join(
    rootDir,
    `s_${encodeURIComponent(sessionId)}`,
    KERNEL_PROJECTION_SNAPSHOT_FILE
  );
}

/** identity-only 调用方（stats/outline/search 等）使用的轻量元数据文件 */
export function snapshotMetaPathForSession(
  rootDir: string,
  sessionId: string
): string {
  return path.join(
    rootDir,
    `s_${encodeURIComponent(sessionId)}`,
    KERNEL_PROJECTION_META_FILE
  );
}

function snapshotChecksum(snapshot: SessionProjectionSnapshot): string {
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

interface SnapshotHeaderMeta {
  formatGeneration: number;
  lastSeq: number;
  sizeBytes: number;
  eventCount: number;
}

function parseSnapshotHeaderMeta(
  header: string,
  sessionId: string
): SnapshotHeaderMeta | null {
  if (!/"version"\s*:\s*1\b/.test(header)) return null;
  const sidMatch = /"sessionId"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(header);
  if (!sidMatch) return null;
  let decodedSid: string;
  try {
    decodedSid = JSON.parse(`"${sidMatch[1]}"`) as string;
  } catch {
    return null;
  }
  if (decodedSid !== sessionId) return null;
  const readNumber = (key: string): number | null => {
    const match = new RegExp(`"${key}"\\s*:\\s*(\\d+)`).exec(header);
    if (!match) return null;
    const value = Number.parseInt(match[1], 10);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  };
  const formatGeneration = readNumber('formatGeneration');
  const lastSeq = readNumber('lastSeq');
  const sizeBytes = readNumber('sizeBytes');
  const eventCount = readNumber('eventCount');
  if (
    formatGeneration === null ||
    formatGeneration < 1 ||
    lastSeq === null ||
    sizeBytes === null ||
    eventCount === null
  ) {
    return null;
  }
  return { formatGeneration, lastSeq, sizeBytes, eventCount };
}

async function syncDir(dir: string): Promise<void> {
  await syncDirectoryBestEffort(dir, {
    label: 'projectionSnapshot',
    logDebug: (message, meta) => logger.debug(message, meta),
  });
}

export class SessionProjectionSnapshotStore {
  private readonly writeChains = new Map<string, Promise<void>>();

  constructor(private readonly rootDir: string) {}

  private enqueue(sessionId: string, task: () => Promise<void>): Promise<void> {
    const previous = this.writeChains.get(sessionId) ?? Promise.resolve();
    const next = previous.then(task, task);
    this.writeChains.set(sessionId, next);
    const cleanup = (): void => {
      if (this.writeChains.get(sessionId) === next) {
        this.writeChains.delete(sessionId);
      }
    };
    next.then(cleanup, cleanup);
    return next;
  }

  async load(
    sessionId: string,
    identity: ProjectionSnapshotIdentity
  ): Promise<LoadedProjectionSnapshot | null> {
    const filePath = snapshotPathForSession(this.rootDir, sessionId);
    let raw: string;
    try {
      raw = await fs.readFile(filePath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      logger.warn('projectionSnapshot: 读取快照失败，回退重建', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
    let parsed: Partial<StoredProjectionSnapshot>;
    try {
      parsed = JSON.parse(raw) as Partial<StoredProjectionSnapshot>;
    } catch (err) {
      // @ignore-catch — 快照损坏按该会话缓存不可用丢弃，重建事件投影
      kernelMetrics.inc(KERNEL_METRIC.snapshotCorruptDiscarded);
      logger.warn('projectionSnapshot: 快照损坏，丢弃并重建', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
    if (
      parsed.version !== 1 ||
      parsed.sessionId !== sessionId ||
      !parsed.snapshot ||
      !Number.isInteger(parsed.eventCount) ||
      (parsed.eventCount as number) < 0 ||
      typeof parsed.checksum !== 'string' ||
      parsed.checksum !== snapshotChecksum(parsed.snapshot)
    ) {
      kernelMetrics.inc(KERNEL_METRIC.snapshotCorruptDiscarded);
      logger.warn('projectionSnapshot: 快照版本/身份/校验失败，丢弃并重建', {
        sessionId,
      });
      return null;
    }
    if (
      parsed.formatGeneration !== identity.formatGeneration ||
      parsed.lastSeq !== identity.lastSeq ||
      parsed.sizeBytes !== identity.sizeBytes
    ) {
      // 日志已追加/变化：不是损坏，回退重建并覆盖快照
      return null;
    }
    return {
      snapshot: parsed.snapshot,
      eventCount: parsed.eventCount as number,
    };
  }

  /**
   * 轻量读取 identity 元数据（eventCount），不解析完整 snapshot（surface/messages）。
   *
   * 优先读取 save() 同步写入的小元数据文件；旧版本只有完整 snapshot 时，
   * 仅读取文件头部字段（version/sessionId/identity/eventCount）并校验身份，
   * 避免为 /stats 等只需 eventRevision 的调用解析/校验多 MB 快照。
   */
  async loadMeta(
    sessionId: string,
    identity: ProjectionSnapshotIdentity
  ): Promise<{ eventCount: number } | null> {
    const metaPath = snapshotMetaPathForSession(this.rootDir, sessionId);
    try {
      const raw = await fs.readFile(metaPath, 'utf-8');
      const parsed = JSON.parse(raw) as {
        version?: unknown;
        sessionId?: unknown;
        formatGeneration?: unknown;
        lastSeq?: unknown;
        sizeBytes?: unknown;
        eventCount?: unknown;
      };
      if (
        parsed.version === 1 &&
        parsed.sessionId === sessionId &&
        parsed.formatGeneration === identity.formatGeneration &&
        parsed.lastSeq === identity.lastSeq &&
        parsed.sizeBytes === identity.sizeBytes &&
        Number.isInteger(parsed.eventCount) &&
        (parsed.eventCount as number) >= 0
      ) {
        return { eventCount: parsed.eventCount as number };
      }
      // 元数据与当前 stat 身份不匹配/损坏：返回 null 由调用方回退，不盲信旧值。
      return null;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        logger.debug('projectionSnapshotMeta: 读取元数据失败，回退头部探测', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const snapshotPath = snapshotPathForSession(this.rootDir, sessionId);
    let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
    try {
      handle = await fs.open(snapshotPath, 'r');
      const buffer = Buffer.alloc(4096);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const header = buffer.toString('utf-8', 0, bytesRead);
      const meta = parseSnapshotHeaderMeta(header, sessionId);
      if (
        meta &&
        meta.formatGeneration === identity.formatGeneration &&
        meta.lastSeq === identity.lastSeq &&
        meta.sizeBytes === identity.sizeBytes
      ) {
        return { eventCount: meta.eventCount };
      }
      return null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.debug('projectionSnapshotMeta: 读取快照头部失败', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return null;
    } finally {
      if (handle) {
        await handle.close().catch(() => {});
      }
    }
  }

  private async saveMetaUnlocked(
    sessionId: string,
    identity: ProjectionSnapshotIdentity,
    eventCount: number
  ): Promise<void> {
    const metaPath = snapshotMetaPathForSession(this.rootDir, sessionId);
    const record = {
      version: 1,
      sessionId,
      formatGeneration: identity.formatGeneration,
      lastSeq: identity.lastSeq,
      sizeBytes: identity.sizeBytes,
      eventCount,
    };
    const tmpPath = `${metaPath}.tmp.${randomUUID()}`;
    try {
      await fs.mkdir(path.dirname(metaPath), { recursive: true });
      await fs.writeFile(tmpPath, JSON.stringify(record), 'utf-8');
      try {
        await fs.rename(tmpPath, metaPath);
      } catch {
        await fs.rm(metaPath, { force: true }).catch(() => {});
        await fs.rename(tmpPath, metaPath);
      }
    } catch (err) {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
      logger.debug('projectionSnapshotMeta: 写入元数据失败（不影响完整快照）', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async save(
    sessionId: string,
    identity: ProjectionSnapshotIdentity,
    snapshot: SessionProjectionSnapshot,
    eventCount: number
  ): Promise<void> {
    return this.enqueue(sessionId, () =>
      this.saveUnlocked(sessionId, identity, snapshot, eventCount)
    );
  }

  private async saveUnlocked(
    sessionId: string,
    identity: ProjectionSnapshotIdentity,
    snapshot: SessionProjectionSnapshot,
    eventCount: number
  ): Promise<void> {
    const filePath = snapshotPathForSession(this.rootDir, sessionId);
    const record: StoredProjectionSnapshot = {
      version: 1,
      sessionId,
      formatGeneration: identity.formatGeneration,
      lastSeq: identity.lastSeq,
      sizeBytes: identity.sizeBytes,
      eventCount,
      checksum: snapshotChecksum(snapshot),
      snapshot,
    };
    const tmpPath = `${filePath}.tmp.${randomUUID()}`;
    let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
    try {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      handle = await fs.open(tmpPath, 'w');
      await handle.writeFile(JSON.stringify(record), 'utf-8');
      await handle.sync();
      await handle.close();
      handle = null;
      await fs.rename(tmpPath, filePath);
      await syncDir(path.dirname(filePath));
      await this.saveMetaUnlocked(sessionId, identity, eventCount);
    } catch (err) {
      // @ignore-catch — 派生快照写入失败不阻断主流程，仅告警/指标并回退重建
      kernelMetrics.inc(KERNEL_METRIC.snapshotWriteFailed);
      if (handle) {
        try {
          await handle.close();
        } catch (closeErr) {
          // @ignore-catch — 清理失败不掩盖原始写入错误
          logger.debug('projectionSnapshot: 关闭临时句柄失败', {
            tmpPath,
            error:
              closeErr instanceof Error ? closeErr.message : String(closeErr),
          });
        }
      }
      try {
        await fs.rm(tmpPath, { force: true });
      } catch (rmErr) {
        // @ignore-catch — 清理失败不掩盖原始写入错误
        logger.debug('projectionSnapshot: 清理临时文件失败', {
          tmpPath,
          error: rmErr instanceof Error ? rmErr.message : String(rmErr),
        });
      }
      logger.warn('projectionSnapshot: 写入快照失败，回退重建', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async remove(sessionId: string): Promise<void> {
    return this.enqueue(sessionId, async () => {
      const filePath = snapshotPathForSession(this.rootDir, sessionId);
      const metaPath = snapshotMetaPathForSession(this.rootDir, sessionId);
      try {
        await fs.rm(filePath, { force: true });
        await fs.rm(metaPath, { force: true });
      } catch (err) {
        logger.warn('projectionSnapshot: 删除快照失败', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
  }
}
