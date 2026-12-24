/**
 * 阶段 P3（2026-12-22）：canary 回退编排。
 *
 * 回退顺序（先保留可回退数据，再改路由）：
 * 1) 只读读取新内核事件并反向导出旧 messages.jsonl 投影；
 * 2) 可选备份现有旧投影文件；
 * 3) 临时文件 + rename 原子写回旧投影；
 * 4) 成功后才调用策略存储 disableSession（任一前置步骤失败不改策略）。
 */
import fs from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";
import { getLogger } from "@openliri/infra/monitoring";
import type { SessionPersistencePort } from "../contracts/sessionPersistenceContract";
import type { SessionCanaryPolicyStore } from "./SessionCanaryPolicy";
import type { LiriEvent } from "../types/events";
import {
  exportKernelEventsToLegacyMessages,
  serializeLegacyMessagesJsonl,
} from "./KernelLegacyExport";
import { readSessionProjectionOverlayFromMetadataFile } from "./SessionMessageProjectionOverlay";
import { syncDirectoryBestEffort } from "./DurableDirectory";
import {
  MAINTENANCE_JOURNAL_KIND,
  MAINTENANCE_JOURNAL_PHASE,
  clearMaintenanceJournal,
  rollbackMaintenanceJournalPath,
  writeMaintenanceJournal,
  type MaintenanceJournalEntry,
} from "./SessionMaintenanceJournal";

const logger = getLogger("session:kernel:rollback");

export interface RollbackKernelSessionOptions {
  sessionId: string;
  port: SessionPersistencePort;
  store: SessionCanaryPolicyStore;
  /** 旧投影输出路径（通常为该会话的 messages.jsonl） */
  legacyFilePath: string;
  /** 可选：旧会话 session.json 路径（缺省取 legacyFilePath 同目录 session.json） */
  sessionMetadataPath?: string;
  /** 默认 true：输出前把现有旧投影复制为 `<legacyFilePath>.bak` */
  backupExisting?: boolean;
  /** 可选：旧事件日志输出路径；缺省当 legacyFilePath 为 messages.jsonl 时同目录 events.jsonl */
  legacyEventsFilePath?: string;
}

export interface RollbackKernelSessionResult {
  sessionId: string;
  exportedMessages: number;
  outputPath: string;
  backupPath?: string;
  exportedEvents?: number;
  eventsOutputPath?: string;
  eventsBackupPath?: string;
  disableList: string[];
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

function uniqueBackupPath(filePath: string): string {
  return `${filePath}.bak.${Date.now()}.${randomUUID()}`;
}

async function syncParentDir(dir: string): Promise<void> {
  await syncDirectoryBestEffort(dir, {
    label: "rollback",
    logDebug: (message, meta) => logger.debug(message, meta),
  });
}

async function syncExistingFile(filePath: string): Promise<void> {
  const handle = await fs.open(filePath, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncParentDir(path.dirname(filePath));
}

async function stageFileDurable(
  finalPath: string,
  data: string,
): Promise<string> {
  const tmpPath = `${finalPath}.kernel-export.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(tmpPath, "w");
    await handle.writeFile(data, "utf-8");
    await handle.sync();
    await handle.close();
    handle = null;
    return tmpPath;
  } catch (err) {
    if (handle) {
      try {
        await handle.close();
      } catch (closeErr) {
        // @ignore-catch — 清理失败不掩盖原始错误
        logger.debug("rollback: 关闭 staging 句柄失败", {
          tmpPath,
          error:
            closeErr instanceof Error ? closeErr.message : String(closeErr),
        });
      }
    }
    try {
      await fs.rm(tmpPath, { force: true });
    } catch (rmErr) {
      // @ignore-catch — 清理失败不掩盖原始错误
      logger.debug("rollback: 清理 staging 文件失败", {
        tmpPath,
        error: rmErr instanceof Error ? rmErr.message : String(rmErr),
      });
    }
    throw err;
  }
}

async function stageEventsJsonlDurable(
  finalPath: string,
  events: readonly LiriEvent[],
): Promise<string> {
  const tmpPath = `${finalPath}.kernel-export.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(tmpPath, "w");
    let chunk = "";
    for (const event of events) {
      chunk += `${JSON.stringify(event)}\n`;
      if (chunk.length >= 64 * 1024) {
        await handle.write(chunk, undefined, "utf-8");
        chunk = "";
      }
    }
    if (chunk.length > 0) await handle.write(chunk, undefined, "utf-8");
    await handle.sync();
    await handle.close();
    handle = null;
    return tmpPath;
  } catch (err) {
    if (handle) {
      try {
        await handle.close();
      } catch (closeErr) {
        // @ignore-catch — 清理失败不掩盖原始错误
        logger.debug("rollback: 关闭事件 staging 句柄失败", {
          tmpPath,
          error:
            closeErr instanceof Error ? closeErr.message : String(closeErr),
        });
      }
    }
    try {
      await fs.rm(tmpPath, { force: true });
    } catch (rmErr) {
      // @ignore-catch — 清理失败不掩盖原始错误
      logger.debug("rollback: 清理事件 staging 文件失败", {
        tmpPath,
        error: rmErr instanceof Error ? rmErr.message : String(rmErr),
      });
    }
    throw err;
  }
}

type LeaseCapablePort = SessionPersistencePort & {
  withSessionWriteLease?: <T>(
    sessionId: string,
    fn: () => Promise<T>,
  ) => Promise<T>;
};

async function withRollbackLease<T>(
  port: SessionPersistencePort,
  sessionId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const leasePort = port as LeaseCapablePort;
  if (typeof leasePort.withSessionWriteLease === "function") {
    return leasePort.withSessionWriteLease(sessionId, fn);
  }
  return fn();
}

export async function rollbackKernelSessionToLegacy(
  options: RollbackKernelSessionOptions,
): Promise<RollbackKernelSessionResult> {
  const { sessionId, port, store, legacyFilePath } = options;
  return withRollbackLease(port, sessionId, async () => {
    // 1) 读取事件并派生旧投影（缺失内核会话/格式非法会在此抛错，不触碰策略）
    const reader = await port.openReadOnly(sessionId);
    const events: LiriEvent[] = [];
    try {
      for await (const event of reader.readAll()) events.push(event);
    } finally {
      await reader.close();
    }
    // 回退导出的旧投影必须与旧 UI/新内核读路径同口径应用删除墓碑与编辑覆盖，
    // 否则回退后已删除消息会复活、编辑内容恢复为旧文案。
    const overlay = await readSessionProjectionOverlayFromMetadataFile(
      options.sessionMetadataPath ??
        path.join(path.dirname(legacyFilePath), "session.json"),
    );
    const messages = exportKernelEventsToLegacyMessages(events, overlay);
    const jsonl = serializeLegacyMessagesJsonl(messages);

    // 2) 可选备份现有旧投影：唯一命名，不覆盖历史 .bak
    let backupPath: string | undefined;
    if (
      options.backupExisting !== false &&
      (await fileExists(legacyFilePath))
    ) {
      backupPath = uniqueBackupPath(legacyFilePath);
      await fs.copyFile(legacyFilePath, backupPath);
      await syncExistingFile(backupPath);
    }

    // 3) 旧事件路径与 staging：全部先写唯一临时文件 + fsync
    const legacyEventsPath =
      options.legacyEventsFilePath ??
      (path.basename(legacyFilePath) === "messages.jsonl"
        ? path.join(path.dirname(legacyFilePath), "events.jsonl")
        : undefined);
    let eventsBackupPath: string | undefined;
    if (legacyEventsPath !== undefined) {
      if (
        options.backupExisting !== false &&
        (await fileExists(legacyEventsPath))
      ) {
        eventsBackupPath = uniqueBackupPath(legacyEventsPath);
        await fs.copyFile(legacyEventsPath, eventsBackupPath);
        await syncExistingFile(eventsBackupPath);
      }
    }
    const messagesTmpPath = await stageFileDurable(legacyFilePath, jsonl);
    const eventsTmpPath =
      legacyEventsPath !== undefined
        ? await stageEventsJsonlDurable(legacyEventsPath, events)
        : undefined;

    const journalPath = rollbackMaintenanceJournalPath(
      sessionId,
      legacyFilePath,
    );
    try {
      const journalEntry: MaintenanceJournalEntry = {
        version: 1,
        kind: MAINTENANCE_JOURNAL_KIND.rollback,
        phase: MAINTENANCE_JOURNAL_PHASE.prepared,
        sessionId,
        startedAt: Date.now(),
        outputPath: legacyFilePath,
        ...(legacyEventsPath !== undefined
          ? { eventsOutputPath: legacyEventsPath }
          : {}),
        ...(backupPath !== undefined ? { backupPath } : {}),
        ...(eventsBackupPath !== undefined ? { eventsBackupPath } : {}),
      };
      await writeMaintenanceJournal(journalPath, journalEntry);

      // 4) 原子发布旧投影与旧事件（staging 已持久化）
      await fs.rename(messagesTmpPath, legacyFilePath);
      await syncParentDir(path.dirname(legacyFilePath));
      if (legacyEventsPath !== undefined && eventsTmpPath !== undefined) {
        await fs.rename(eventsTmpPath, legacyEventsPath);
        await syncParentDir(path.dirname(legacyEventsPath));
        const sessionDir = path.dirname(legacyEventsPath);
        for (const sidecar of ["events.idx", "events.tail"]) {
          await fs.rm(path.join(sessionDir, sidecar), { force: true });
        }
      }

      // 5) 数据发布完成后再推进 journal 阶段，最后才禁用内核路由
      await writeMaintenanceJournal(journalPath, {
        ...journalEntry,
        phase: MAINTENANCE_JOURNAL_PHASE.policyPending,
      });
      const policy = await store.disableSession(sessionId);
      await clearMaintenanceJournal(journalPath);
      return {
        sessionId,
        exportedMessages: messages.length,
        outputPath: legacyFilePath,
        ...(backupPath !== undefined ? { backupPath } : {}),
        ...(legacyEventsPath !== undefined
          ? {
              exportedEvents: events.length,
              eventsOutputPath: legacyEventsPath,
              ...(eventsBackupPath !== undefined ? { eventsBackupPath } : {}),
            }
          : {}),
        disableList: policy.disableList,
      };
    } catch (err) {
      // @ignore-catch — 失败保留 staging/journal 供恢复，临时文件清理失败不掩盖原始错误
      try {
        await fs.rm(messagesTmpPath, { force: true });
        if (eventsTmpPath) await fs.rm(eventsTmpPath, { force: true });
      } catch (cleanupErr) {
        logger.debug("rollback: 清理失败 staging 文件失败", {
          sessionId,
          error:
            cleanupErr instanceof Error
              ? cleanupErr.message
              : String(cleanupErr),
        });
      }
      throw err;
    }
  });
}
