/**
 * 每会话版本化投影快照（T6）。
 *
 * 快照是**可删除重建**的派生缓存，不改变事件事实源；带 sessionId、
 * formatGeneration、lastSeq、sizeBytes、eventCount、checksum 身份校验，
 * 损坏/不匹配时按该会话缓存不可用处理并回退事件重建。
 */
import fs from "fs/promises";
import path from "path";
import { createHash, randomUUID } from "crypto";
import { getLogger } from "@openliri/infra/monitoring";
import type { SessionProjectionSnapshot } from "./SessionProjectionCache";
import { KERNEL_METRIC, kernelMetrics } from "./SessionKernelMetrics";

const logger = getLogger("session:kernel:projection-snapshot");

const KERNEL_PROJECTION_SNAPSHOT_FILE = ".projection.v1.json";

export interface ProjectionSnapshotIdentity {
  formatGeneration: number;
  lastSeq: number;
  sizeBytes: number;
}

interface StoredProjectionSnapshot extends ProjectionSnapshotIdentity {
  version: 1;
  sessionId: string;
  eventCount: number;
  checksum: string;
  snapshot: SessionProjectionSnapshot;
}

export function snapshotPathForSession(
  rootDir: string,
  sessionId: string,
): string {
  return path.join(
    rootDir,
    `s_${encodeURIComponent(sessionId)}`,
    KERNEL_PROJECTION_SNAPSHOT_FILE,
  );
}

function snapshotChecksum(snapshot: SessionProjectionSnapshot): string {
  return createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
}

async function syncDir(dir: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(dir, "r");
    await handle.sync();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (
      code === "EISDIR" ||
      code === "EPERM" ||
      code === "EACCES" ||
      code === "ENOTSUP" ||
      code === "EINVAL"
    ) {
      // @ignore-catch — 平台不支持目录 fsync 的显式降级，已记录 debug
      logger.debug("projectionSnapshot: 当前平台不支持目录 fsync", {
        dir,
        code,
      });
      return;
    }
    throw err;
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch (closeErr) {
        // @ignore-catch — 清理失败不影响主流程，已记录 debug
        logger.debug("projectionSnapshot: 关闭目录句柄失败", {
          dir,
          error:
            closeErr instanceof Error ? closeErr.message : String(closeErr),
        });
      }
    }
  }
}

export class SessionProjectionSnapshotStore {
  constructor(private readonly rootDir: string) {}

  async load(
    sessionId: string,
    identity: ProjectionSnapshotIdentity,
  ): Promise<SessionProjectionSnapshot | null> {
    const filePath = snapshotPathForSession(this.rootDir, sessionId);
    let raw: string;
    try {
      raw = await fs.readFile(filePath, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      logger.warn("projectionSnapshot: 读取快照失败，回退重建", {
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
      logger.warn("projectionSnapshot: 快照损坏，丢弃并重建", {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
    if (
      parsed.version !== 1 ||
      parsed.sessionId !== sessionId ||
      !parsed.snapshot ||
      typeof parsed.checksum !== "string" ||
      parsed.checksum !== snapshotChecksum(parsed.snapshot)
    ) {
      kernelMetrics.inc(KERNEL_METRIC.snapshotCorruptDiscarded);
      logger.warn("projectionSnapshot: 快照版本/身份/校验失败，丢弃并重建", {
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
    return parsed.snapshot;
  }

  async save(
    sessionId: string,
    identity: ProjectionSnapshotIdentity,
    snapshot: SessionProjectionSnapshot,
    eventCount: number,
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
      handle = await fs.open(tmpPath, "w");
      await handle.writeFile(JSON.stringify(record), "utf-8");
      await handle.sync();
      await handle.close();
      handle = null;
      await fs.rename(tmpPath, filePath);
      await syncDir(path.dirname(filePath));
    } catch (err) {
      // @ignore-catch — 派生快照写入失败不阻断主流程，仅告警/指标并回退重建
      kernelMetrics.inc(KERNEL_METRIC.snapshotWriteFailed);
      if (handle) {
        try {
          await handle.close();
        } catch (closeErr) {
          // @ignore-catch — 清理失败不掩盖原始写入错误
          logger.debug("projectionSnapshot: 关闭临时句柄失败", {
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
        logger.debug("projectionSnapshot: 清理临时文件失败", {
          tmpPath,
          error: rmErr instanceof Error ? rmErr.message : String(rmErr),
        });
      }
      logger.warn("projectionSnapshot: 写入快照失败，回退重建", {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async remove(sessionId: string): Promise<void> {
    const filePath = snapshotPathForSession(this.rootDir, sessionId);
    try {
      await fs.rm(filePath, { force: true });
    } catch (err) {
      logger.warn("projectionSnapshot: 删除快照失败", {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
