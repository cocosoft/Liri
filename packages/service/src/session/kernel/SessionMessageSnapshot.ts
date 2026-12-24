/**
 * 每会话持久化消息读快照（可删除重建的派生层）。
 *
 * 事件日志仍是唯一事实源；快照只缓存一次派生后的消息列表，带 version/sessionId/
 * identity/checksum 校验。任何读取/校验/写入失败均回退事件派生，不阻断会话可读性。
 */
import fs from "fs/promises";
import path from "path";
import { createHash, randomUUID } from "crypto";
import { getLogger } from "@openliri/infra/monitoring";
import { KERNEL_METRIC, kernelMetrics } from "./SessionKernelMetrics";
import { syncDirectoryBestEffort } from "./DurableDirectory";

const logger = getLogger("session:kernel:message-snapshot");
const MESSAGE_SNAPSHOT_FILE = ".messages.v1.json";

export interface SessionMessageSnapshotIdentity {
  formatGeneration: number;
  lastSeq: number;
  sizeBytes: number;
  overlayFingerprint: string;
}

interface StoredMessageSnapshot extends SessionMessageSnapshotIdentity {
  version: 1;
  sessionId: string;
  checksum: string;
  messages: unknown[];
}

export function messageSnapshotPathForSession(
  rootDir: string,
  sessionId: string,
): string {
  return path.join(
    rootDir,
    `s_${encodeURIComponent(sessionId)}`,
    MESSAGE_SNAPSHOT_FILE,
  );
}

function messageSnapshotChecksum(messages: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(messages)).digest("hex");
}

function sameIdentity(
  record: SessionMessageSnapshotIdentity,
  identity: SessionMessageSnapshotIdentity,
): boolean {
  return (
    record.formatGeneration === identity.formatGeneration &&
    record.lastSeq === identity.lastSeq &&
    record.sizeBytes === identity.sizeBytes &&
    record.overlayFingerprint === identity.overlayFingerprint
  );
}

export class SessionMessageSnapshotStore {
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
    identity: SessionMessageSnapshotIdentity,
  ): Promise<unknown[] | null> {
    const filePath = messageSnapshotPathForSession(
      this.rootDir,
      sessionId,
    );
    let raw: string;
    try {
      raw = await fs.readFile(filePath, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      logger.warn("messageSnapshot: 读取快照失败，回退事件派生", {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
    let parsedUnknown: unknown;
    try {
      parsedUnknown = JSON.parse(raw);
    } catch (err) {
      // @ignore-catch — 快照损坏按缓存不可用丢弃，回退事件派生
      kernelMetrics.inc(KERNEL_METRIC.snapshotCorruptDiscarded);
      logger.warn("messageSnapshot: 快照损坏，丢弃并回退事件派生", {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
    if (
      !parsedUnknown ||
      typeof parsedUnknown !== "object" ||
      Array.isArray(parsedUnknown)
    ) {
      kernelMetrics.inc(KERNEL_METRIC.snapshotCorruptDiscarded);
      logger.warn("messageSnapshot: 快照不是对象，丢弃并回退事件派生", {
        sessionId,
      });
      return null;
    }
    const parsed = parsedUnknown as Partial<StoredMessageSnapshot>;
    const validMessages =
      Array.isArray(parsed.messages) &&
      typeof parsed.checksum === "string" &&
      parsed.checksum === messageSnapshotChecksum(parsed.messages);
    if (
      parsed.version !== 1 ||
      parsed.sessionId !== sessionId ||
      !validMessages
    ) {
      kernelMetrics.inc(KERNEL_METRIC.snapshotCorruptDiscarded);
      logger.warn("messageSnapshot: 快照版本/身份/校验失败，丢弃并回退", {
        sessionId,
      });
      return null;
    }
    if (!sameIdentity(parsed as StoredMessageSnapshot, identity)) {
      kernelMetrics.inc(KERNEL_METRIC.snapshotRebuild);
      logger.debug("messageSnapshot: identity 不匹配，回退重建", {
        sessionId,
      });
      return null;
    }
    kernelMetrics.inc(KERNEL_METRIC.snapshotHit);
    return parsed.messages as unknown[];
  }

  async save(
    sessionId: string,
    identity: SessionMessageSnapshotIdentity,
    messages: unknown[],
  ): Promise<void> {
    return this.enqueue(sessionId, async () => {
      let serialized: string;
      try {
        const record: StoredMessageSnapshot = {
          version: 1,
          sessionId,
          formatGeneration: identity.formatGeneration,
          lastSeq: identity.lastSeq,
          sizeBytes: identity.sizeBytes,
          overlayFingerprint: identity.overlayFingerprint,
          checksum: messageSnapshotChecksum(messages),
          messages,
        };
        serialized = JSON.stringify(record);
      } catch (err) {
        logger.warn("messageSnapshot: 序列化快照失败，跳过写快照", {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      const filePath = messageSnapshotPathForSession(
        this.rootDir,
        sessionId,
      );
      const tmpPath = `${filePath}.tmp.${randomUUID()}`;
      let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
      try {
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        handle = await fs.open(tmpPath, "w");
        await handle.writeFile(serialized, "utf-8");
        await handle.sync();
        await handle.close();
        handle = null;
        await fs.rename(tmpPath, filePath);
        await syncDirectoryBestEffort(path.dirname(filePath), {
          label: "messageSnapshot",
          logDebug: (message, meta) => logger.debug(message, meta),
        });
      } catch (err) {
        // @ignore-catch — 派生快照写入失败不阻断主流程，只告警/指标并回退重建
        kernelMetrics.inc(KERNEL_METRIC.snapshotWriteFailed);
        if (handle) {
          try {
            await handle.close();
          } catch (closeErr) {
            // @ignore-catch — 清理失败不掩盖原始写入错误
            logger.debug("messageSnapshot: 关闭临时句柄失败", {
              tmpPath,
              error:
                closeErr instanceof Error
                  ? closeErr.message
                  : String(closeErr),
            });
          }
        }
        try {
          await fs.rm(tmpPath, { force: true });
        } catch (rmErr) {
          // @ignore-catch — 清理失败不掩盖原始写入错误
          logger.debug("messageSnapshot: 清理临时文件失败", {
            tmpPath,
            error: rmErr instanceof Error ? rmErr.message : String(rmErr),
          });
        }
        logger.warn("messageSnapshot: 写入快照失败，回退事件派生", {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
  }

  async remove(sessionId: string): Promise<void> {
    const filePath = messageSnapshotPathForSession(
      this.rootDir,
      sessionId,
    );
    try {
      await fs.rm(filePath, { force: true });
    } catch (err) {
      logger.warn("messageSnapshot: 删除快照失败", {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
