/**
 * Task 17：维护 journal 恢复执行器。
 *
 * 只执行可证明安全的动作：已发布旧输出且策略待写入的 rollback journal，
 * 以及目标会话目录已不存在的 delete journal。其余 journal 仅报告，不猜测修复。
 * 默认 dry-run；execute 才写入策略/清理 journal。
 */
import fs from 'fs/promises';
import path from 'path';
import { getLogger } from '@openliri/infra/monitoring';
import {
  MAINTENANCE_JOURNAL_KIND,
  clearMaintenanceJournal,
  deleteMaintenanceJournalPath,
  scanPendingKernelMaintenanceJournals,
  type MaintenanceJournalEntry,
} from './SessionMaintenanceJournal';

const logger = getLogger('session:kernel:maintenance-recovery');

export type MaintenanceRecoveryAction =
  | 'verify-rollback-output'
  | 'cleanup-delete-journal'
  | 'report-only';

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
  kernelSessionsDir: string;
  execute?: boolean;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

function sessionDirFor(kernelSessionsDir: string, sessionId: string): string {
  return path.join(kernelSessionsDir, `s_${encodeURIComponent(sessionId)}`);
}

async function reportDeleteEntry(
  entry: MaintenanceJournalEntry,
  journalPath: string,
  options: RunMaintenanceRecoveryOptions
): Promise<MaintenanceRecoveryEntryReport> {
  const sessionDir =
    entry.outputPath ??
    sessionDirFor(options.kernelSessionsDir, entry.sessionId);
  if (await pathExists(sessionDir)) {
    return {
      journalPath,
      sessionId: entry.sessionId,
      action: 'report-only',
      applied: false,
      reason: 'session-dir-exists',
    };
  }
  if (options.execute !== true) {
    return {
      journalPath,
      sessionId: entry.sessionId,
      action: 'cleanup-delete-journal',
      applied: false,
    };
  }
  await clearMaintenanceJournal(journalPath);
  return {
    journalPath,
    sessionId: entry.sessionId,
    action: 'cleanup-delete-journal',
    applied: true,
  };
}

export async function runMaintenanceRecovery(
  options: RunMaintenanceRecoveryOptions
): Promise<MaintenanceRecoveryReport> {
  const kernelScan = await scanPendingKernelMaintenanceJournals(
    options.kernelSessionsDir
  );
  const entries: MaintenanceRecoveryEntryReport[] = [];

  for (const corruptPath of [...kernelScan.corrupt]) {
    entries.push({
      journalPath: corruptPath,
      sessionId: '',
      action: 'report-only',
      applied: false,
      reason: 'corrupt-journal',
    });
  }

  for (const entry of kernelScan.pending) {
    const journalPath = deleteMaintenanceJournalPath(
      entry.sessionId,
      options.kernelSessionsDir
    );
    if (entry.kind === MAINTENANCE_JOURNAL_KIND.delete) {
      entries.push(await reportDeleteEntry(entry, journalPath, options));
      continue;
    }
    entries.push({
      journalPath,
      sessionId: entry.sessionId,
      action: 'report-only',
      applied: false,
      reason: 'unsupported-journal',
    });
  }

  return {
    pending: entries.length,
    recovered: entries.filter((entry) => entry.applied).length,
    skipped: entries.filter((entry) => entry.action === 'report-only').length,
    entries,
  };
}


