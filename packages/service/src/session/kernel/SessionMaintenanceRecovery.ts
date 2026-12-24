/**
 * Task 17：维护 journal 恢复执行器。
 *
 * 只执行可证明安全的动作：已发布旧输出且策略待写入的 rollback journal，
 * 以及目标会话目录已不存在的 delete journal。其余 journal 仅报告，不猜测修复。
 * 默认 dry-run；execute 才写入策略/清理 journal。
 */
import fs from "fs/promises";
import path from "path";
import { getLogger } from "@openliri/infra/monitoring";
import { SessionCanaryPolicyStore } from "./SessionCanaryPolicy";
import {
  MAINTENANCE_JOURNAL_KIND,
  MAINTENANCE_JOURNAL_PHASE,
  clearMaintenanceJournal,
  deleteMaintenanceJournalPath,
  rollbackMaintenanceJournalPath,
  scanPendingKernelMaintenanceJournals,
  scanPendingMaintenanceJournals,
  type MaintenanceJournalEntry,
} from "./SessionMaintenanceJournal";

const logger = getLogger("session:kernel:maintenance-recovery");

export type MaintenanceRecoveryAction =
  | "verify-rollback-output"
  | "disable-policy"
  | "cleanup-delete-journal"
  | "report-only";

export interface MaintenanceRecoveryEntryReport {
  journalPath: string;
  sessionId: string;
  action: MaintenanceRecoveryAction;
  applied: boolean;
  reason?: string;
}

export interface MaintenanceRecoveryReport {
  pending: number;
  recovered: number;
  skipped: number;
  entries: MaintenanceRecoveryEntryReport[];
}

export interface RunMaintenanceRecoveryOptions {
  legacySessionsDir: string;
  kernelSessionsDir: string;
  policyFilePath?: string;
  execute?: boolean;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

function sessionDirFor(
  kernelSessionsDir: string,
  sessionId: string,
): string {
  return path.join(kernelSessionsDir, `s_${encodeURIComponent(sessionId)}`);
}

function journalPathForLegacyEntry(
  entry: MaintenanceJournalEntry,
  legacySessionsDir: string,
  kernelSessionsDir: string,
): string {
  if (entry.kind === MAINTENANCE_JOURNAL_KIND.rollback && entry.outputPath) {
    return rollbackMaintenanceJournalPath(entry.sessionId, entry.outputPath);
  }
  return path.join(
    legacySessionsDir,
    entry.sessionId,
    `.kernel-rollback-${encodeURIComponent(entry.sessionId)}.journal.json`,
  );
}

function journalPathForKernelEntry(
  entry: MaintenanceJournalEntry,
  kernelSessionsDir: string,
): string {
  return deleteMaintenanceJournalPath(entry.sessionId, kernelSessionsDir);
}

async function reportRollbackEntry(
  entry: MaintenanceJournalEntry,
  journalPath: string,
  options: RunMaintenanceRecoveryOptions,
  policyStore: SessionCanaryPolicyStore | null,
  policyIssue?: string,
): Promise<MaintenanceRecoveryEntryReport> {
  if (entry.phase !== MAINTENANCE_JOURNAL_PHASE.policyPending) {
    return {
      journalPath,
      sessionId: entry.sessionId,
      action: "report-only",
      applied: false,
      reason: "rollback-not-published",
    };
  }
  if (!entry.outputPath) {
    return {
      journalPath,
      sessionId: entry.sessionId,
      action: "report-only",
      applied: false,
      reason: "rollback-output-missing",
    };
  }
  const outputs = [entry.outputPath];
  if (entry.eventsOutputPath) outputs.push(entry.eventsOutputPath);
  for (const output of outputs) {
    if (!(await pathExists(output))) {
      return {
        journalPath,
        sessionId: entry.sessionId,
        action: "report-only",
        applied: false,
        reason: "rollback-output-missing",
      };
    }
  }
  if (
    !(await pathExists(
      sessionDirFor(options.kernelSessionsDir, entry.sessionId),
    ))
  ) {
    return {
      journalPath,
      sessionId: entry.sessionId,
      action: "report-only",
      applied: false,
      reason: "session-dir-missing",
    };
  }
  if (!policyStore) {
    return {
      journalPath,
      sessionId: entry.sessionId,
      action: "report-only",
      applied: false,
      reason: policyIssue ?? "policy-file-missing",
    };
  }
  if (options.execute !== true) {
    return {
      journalPath,
      sessionId: entry.sessionId,
      action: "disable-policy",
      applied: false,
    };
  }
  await policyStore.disableSession(entry.sessionId);
  await clearMaintenanceJournal(journalPath);
  return {
    journalPath,
    sessionId: entry.sessionId,
    action: "disable-policy",
    applied: true,
  };
}

async function reportDeleteEntry(
  entry: MaintenanceJournalEntry,
  journalPath: string,
  options: RunMaintenanceRecoveryOptions,
): Promise<MaintenanceRecoveryEntryReport> {
  const sessionDir =
    entry.outputPath ??
    sessionDirFor(options.kernelSessionsDir, entry.sessionId);
  if (await pathExists(sessionDir)) {
    return {
      journalPath,
      sessionId: entry.sessionId,
      action: "report-only",
      applied: false,
      reason: "session-dir-exists",
    };
  }
  if (options.execute !== true) {
    return {
      journalPath,
      sessionId: entry.sessionId,
      action: "cleanup-delete-journal",
      applied: false,
    };
  }
  await clearMaintenanceJournal(journalPath);
  return {
    journalPath,
    sessionId: entry.sessionId,
    action: "cleanup-delete-journal",
    applied: true,
  };
}

export async function runMaintenanceRecovery(
  options: RunMaintenanceRecoveryOptions,
): Promise<MaintenanceRecoveryReport> {
  const legacyScan = await scanPendingMaintenanceJournals(
    options.legacySessionsDir,
  );
  const kernelScan = await scanPendingKernelMaintenanceJournals(
    options.kernelSessionsDir,
  );
  let policyStore: SessionCanaryPolicyStore | null = null;
  let policyIssue: string | undefined;
  if (options.policyFilePath) {
    if (!(await pathExists(options.policyFilePath))) {
      policyIssue = "policy-file-missing";
    } else {
      const candidate = new SessionCanaryPolicyStore(options.policyFilePath);
      try {
        await candidate.load();
        policyStore = candidate;
      } catch (err) {
        // @ignore-catch — 损坏策略文件转为 report-only 结果，不中断其它 journal 报告
        logger.warn("维护恢复：策略文件损坏，跳过执行", {
          policyFilePath: options.policyFilePath,
          error: err instanceof Error ? err.message : String(err),
        });
        policyIssue = "policy-file-corrupt";
      }
    }
  } else {
    policyIssue = "policy-file-missing";
  }
  const entries: MaintenanceRecoveryEntryReport[] = [];

  for (const corruptPath of [...legacyScan.corrupt, ...kernelScan.corrupt]) {
    entries.push({
      journalPath: corruptPath,
      sessionId: "",
      action: "report-only",
      applied: false,
      reason: "corrupt-journal",
    });
  }

  for (const entry of legacyScan.pending) {
    const journalPath = journalPathForLegacyEntry(
      entry,
      options.legacySessionsDir,
      options.kernelSessionsDir,
    );
    if (entry.kind === MAINTENANCE_JOURNAL_KIND.rollback) {
      entries.push(
        await reportRollbackEntry(
          entry,
          journalPath,
          options,
          policyStore,
          policyIssue,
        ),
      );
      continue;
    }
    entries.push({
      journalPath,
      sessionId: entry.sessionId,
      action: "report-only",
      applied: false,
      reason: "unsupported-journal",
    });
  }

  for (const entry of kernelScan.pending) {
    const journalPath = journalPathForKernelEntry(
      entry,
      options.kernelSessionsDir,
    );
    if (entry.kind === MAINTENANCE_JOURNAL_KIND.delete) {
      entries.push(await reportDeleteEntry(entry, journalPath, options));
      continue;
    }
    entries.push({
      journalPath,
      sessionId: entry.sessionId,
      action: "report-only",
      applied: false,
      reason: "unsupported-journal",
    });
  }

  return {
    pending: entries.length,
    recovered: entries.filter((entry) => entry.applied).length,
    skipped: entries.filter((entry) => entry.action === "report-only").length,
    entries,
  };
}
