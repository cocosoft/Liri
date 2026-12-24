/**
 * 会话维护操作 journal（T3）：回退/迁移等两阶段发布的中断恢复依据。
 *
 * 仅记录可恢复的维护元数据，不改变事件事实源；写入采用唯一临时文件 +
 * fsync + 原子 rename + 父目录同步。
 */
import fs from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";
import { getLogger } from "@openliri/infra/monitoring";

const logger = getLogger("session:kernel:maintenance");

export const MAINTENANCE_JOURNAL_KIND = {
  rollback: 1,
  delete: 2,
  migration: 3,
} as const;

export type MaintenanceJournalKind =
  (typeof MAINTENANCE_JOURNAL_KIND)[keyof typeof MAINTENANCE_JOURNAL_KIND];

export const MAINTENANCE_JOURNAL_PHASE = {
  prepared: 0,
  published: 1,
  policyPending: 2,
} as const;

export type MaintenanceJournalPhase =
  (typeof MAINTENANCE_JOURNAL_PHASE)[keyof typeof MAINTENANCE_JOURNAL_PHASE];

export interface MaintenanceJournalEntry {
  version: 1;
  kind: MaintenanceJournalKind;
  phase: MaintenanceJournalPhase;
  sessionId: string;
  startedAt: number;
  outputPath?: string;
  eventsOutputPath?: string;
  backupPath?: string;
  eventsBackupPath?: string;
}

export function rollbackMaintenanceJournalPath(
  sessionId: string,
  legacyFilePath: string,
): string {
  return path.join(
    path.dirname(legacyFilePath),
    `.kernel-rollback-${encodeURIComponent(sessionId)}.journal.json`,
  );
}

async function syncParentDir(dir: string): Promise<void> {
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
      logger.debug("maintenanceJournal: 当前平台不支持目录 fsync", {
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
      } catch (err) {
        // @ignore-catch — 清理失败不影响主流程，已记录 debug
        logger.debug("maintenanceJournal: 关闭目录句柄失败", {
          dir,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}

async function writeJsonDurable(
  filePath: string,
  payload: unknown,
): Promise<void> {
  const tmpPath = `${filePath}.tmp.${randomUUID()}`;
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(tmpPath, "w");
    await handle.writeFile(JSON.stringify(payload, null, 2), "utf-8");
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(tmpPath, filePath);
    await syncParentDir(path.dirname(filePath));
  } catch (err) {
    if (handle) {
      try {
        await handle.close();
      } catch (closeErr) {
        // @ignore-catch — 清理失败不掩盖原始写入错误
        logger.debug("maintenanceJournal: 关闭临时句柄失败", {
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
      logger.debug("maintenanceJournal: 清理临时文件失败", {
        tmpPath,
        error: rmErr instanceof Error ? rmErr.message : String(rmErr),
      });
    }
    throw err;
  }
}

export function deleteMaintenanceJournalPath(
  sessionId: string,
  kernelRoot: string,
): string {
  return path.join(
    kernelRoot,
    `.kernel-delete-${encodeURIComponent(sessionId)}.journal.json`,
  );
}

export async function writeMaintenanceJournal(
  journalPath: string,
  entry: MaintenanceJournalEntry,
): Promise<void> {
  await fs.mkdir(path.dirname(journalPath), { recursive: true });
  await writeJsonDurable(journalPath, entry);
}

export async function clearMaintenanceJournal(
  journalPath: string,
): Promise<void> {
  await fs.rm(journalPath, { force: true });
}

export async function scanPendingKernelMaintenanceJournals(
  kernelSessionsDir: string,
): Promise<{
  pending: MaintenanceJournalEntry[];
  corrupt: string[];
}> {
  const pending: MaintenanceJournalEntry[] = [];
  const corrupt: string[] = [];
  let entries: string[];
  try {
    entries = await fs.readdir(kernelSessionsDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { pending, corrupt };
    }
    throw err;
  }
  for (const name of entries) {
    if (
      !name.startsWith(".kernel-delete-") ||
      !name.endsWith(".journal.json")
    ) {
      continue;
    }
    const journalPath = path.join(kernelSessionsDir, name);
    try {
      const raw = await fs.readFile(journalPath, "utf-8");
      const parsed = JSON.parse(raw) as Partial<MaintenanceJournalEntry>;
      if (
        parsed.version !== 1 ||
        typeof parsed.kind !== "number" ||
        typeof parsed.phase !== "number" ||
        typeof parsed.sessionId !== "string"
      ) {
        corrupt.push(journalPath);
        continue;
      }
      pending.push(parsed as MaintenanceJournalEntry);
    } catch (err) {
      // @ignore-catch — 损坏 journal 记录为待诊断项，不阻断 doctor/soak
      logger.warn("maintenanceJournal: 读取待恢复 delete journal 失败", {
        journalPath,
        error: err instanceof Error ? err.message : String(err),
      });
      corrupt.push(journalPath);
    }
  }
  return { pending, corrupt };
}

export async function scanPendingMaintenanceJournals(
  legacySessionsDir: string,
): Promise<{
  pending: MaintenanceJournalEntry[];
  corrupt: string[];
}> {
  const pending: MaintenanceJournalEntry[] = [];
  const corrupt: string[] = [];
  let entries: Array<{ isDirectory(): boolean; name: string }>;
  try {
    entries = await fs.readdir(legacySessionsDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { pending, corrupt };
    }
    throw err;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(legacySessionsDir, entry.name);
    let files: string[];
    try {
      files = await fs.readdir(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    for (const name of files) {
      if (
        !name.startsWith(".kernel-rollback-") ||
        !name.endsWith(".journal.json")
      ) {
        continue;
      }
      const journalPath = path.join(dir, name);
      try {
        const raw = await fs.readFile(journalPath, "utf-8");
        const parsed = JSON.parse(raw) as Partial<MaintenanceJournalEntry>;
        if (
          parsed.version !== 1 ||
          typeof parsed.kind !== "number" ||
          typeof parsed.phase !== "number" ||
          typeof parsed.sessionId !== "string"
        ) {
          corrupt.push(journalPath);
          continue;
        }
        pending.push(parsed as MaintenanceJournalEntry);
      } catch (err) {
        // @ignore-catch — 损坏 journal 记录为待诊断项，不阻断 doctor/soak
        logger.warn("maintenanceJournal: 读取待恢复 journal 失败", {
          journalPath,
          error: err instanceof Error ? err.message : String(err),
        });
        corrupt.push(journalPath);
      }
    }
  }
  return { pending, corrupt };
}
