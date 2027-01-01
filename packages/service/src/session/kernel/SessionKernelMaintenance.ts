/**
 * 阶段 P3（2026-12-22）：会话内核维护命令入口（CLI/HTTP 共用编排）。
 *
 * 支持：migrate/status/verify/doctor/compress/soak/recover/rollback-generation/upgrade-format/diff/bisect/replay。
 * 双轨 canary/shadow 写路径已退休；仅保留只读诊断（diff/bisect/replay）。
 */
import fs from 'fs/promises';
import path from 'path';
import type { LiriEvent } from '../types/events';
import { JsonlSessionPersistence } from './JsonlSessionPersistence';
import {
  buildSessionKernelHealthReport,
  type SessionKernelHealthReport,
} from './SessionKernelHealth';
import {
  compressKernelSessionLog,
  type CompressKernelSessionLogResult,
} from './SessionLogCompression';
import {
  KERNEL_METRIC,
  kernelMetrics,
  type KernelMetricKey,
} from './SessionKernelMetrics';
import { SessionAlreadyOwnedError } from '../contracts/sessionPersistenceContract';
import {
  runMaintenanceRecovery,
  type MaintenanceRecoveryReport,
} from './SessionMaintenanceRecovery';
import {
  upgradeKernelSessionFormats,
  type UpgradeSessionFormatsReport,
} from './SessionFormatUpgrade';

export const SESSION_KERNEL_COMMAND = {
  status: 'status',
  verify: 'verify',
  rollbackGeneration: 'rollback-generation',
  doctor: 'doctor',
  compress: 'compress',
  soak: 'soak',
  recover: 'recover',
  upgradeFormat: 'upgrade-format',
  replay: 'replay',
} as const;

export type SessionKernelCommand =
  (typeof SESSION_KERNEL_COMMAND)[keyof typeof SESSION_KERNEL_COMMAND];

export interface SessionKernelMaintenanceOptions {
  command: SessionKernelCommand;
  kernelSessionsDir: string;
  /** 会话 ID（rollback 专用） */
  sessionId?: string;
  /** migrate 专用：默认 false（dry-run） */
  execute?: boolean;
  /** rollback-generation 专用：目标旧代际 */
  targetGeneration?: number;
  /** soak 专用：运行中服务的 GET /v1/health/report JSON 文件 */
  runtimeHealthFilePath?: string;
  /** cleanup-legacy 专用：清理前备份目录 */
  backupDir?: string;
  /** upgrade-format 专用：显式允许目标代高于当前默认代（仅演练/测试） */
  allowTargetAheadOfDefault?: boolean;
  /** upgrade-format 专用：单批最多处理待升级会话数 */
  limit?: number;
}

export type SessionKernelMaintenanceResult =
  | {
      command: typeof SESSION_KERNEL_COMMAND.status;
      status: SessionKernelHealthReport;
    }
  | {
      command: typeof SESSION_KERNEL_COMMAND.verify;
      verify: Awaited<ReturnType<JsonlSessionPersistence['verifyFormat']>>;
    }
  | {
      command: typeof SESSION_KERNEL_COMMAND.rollbackGeneration;
      rollbackGeneration: Awaited<
        ReturnType<JsonlSessionPersistence['rollbackGeneration']>
      >;
    }
  | {
      command: typeof SESSION_KERNEL_COMMAND.doctor;
      health: SessionKernelHealthReport;
    }
  | {
      command: typeof SESSION_KERNEL_COMMAND.compress;
      compression: { results: CompressKernelSessionLogResult[] };
    }
  | {
      command: typeof SESSION_KERNEL_COMMAND.soak;
      soak: {
        ok: boolean;
        failures: string[];
        warnings: string[];
        health: SessionKernelHealthReport;
      };
    }
  | {
      command: typeof SESSION_KERNEL_COMMAND.recover;
      recovery: MaintenanceRecoveryReport;
    }
  | {
      command: typeof SESSION_KERNEL_COMMAND.upgradeFormat;
      upgradeFormat: UpgradeSessionFormatsReport;
    }
  | {
      command: typeof SESSION_KERNEL_COMMAND.replay;
      sessionId: string;
      replay: import('./SessionTraceReplay').SessionTraceReplayReport;
    };

export async function runSessionKernelMaintenance(
  options: SessionKernelMaintenanceOptions
): Promise<SessionKernelMaintenanceResult> {
  const port = new JsonlSessionPersistence(options.kernelSessionsDir);
  if (options.command === SESSION_KERNEL_COMMAND.upgradeFormat) {
    return {
      command: SESSION_KERNEL_COMMAND.upgradeFormat,
      upgradeFormat: await upgradeKernelSessionFormats({
        kernelSessionsDir: options.kernelSessionsDir,
        ...(options.targetGeneration !== undefined
          ? { targetGeneration: options.targetGeneration }
          : {}),
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        execute: options.execute === true,
        ...(options.allowTargetAheadOfDefault
          ? { allowTargetAheadOfDefault: true }
          : {}),
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
      }),
    };
  }
  if (options.command === SESSION_KERNEL_COMMAND.verify) {
    if (!options.sessionId) {
      throw new Error('verify requires sessionId');
    }
    return {
      command: SESSION_KERNEL_COMMAND.verify,
      verify: await port.verifyFormat(options.sessionId),
    };
  }
  if (options.command === SESSION_KERNEL_COMMAND.replay) {
    if (!options.sessionId) throw new Error('replay requires sessionId');
    const { replayKernelSessionTrace } = await import('./SessionTraceReplay');
    const replay = await replayKernelSessionTrace({
      port,
      sessionId: options.sessionId,
      messageSnapshotRoot: options.kernelSessionsDir,
    });
    return {
      command: SESSION_KERNEL_COMMAND.replay,
      sessionId: options.sessionId,
      replay,
    };
  }
  if (options.command === SESSION_KERNEL_COMMAND.rollbackGeneration) {
    if (!options.sessionId) {
      throw new Error('rollback-generation requires sessionId');
    }
    if (
      typeof options.targetGeneration !== 'number' ||
      !Number.isFinite(options.targetGeneration)
    ) {
      throw new Error('rollback-generation requires targetGeneration');
    }
    return {
      command: SESSION_KERNEL_COMMAND.rollbackGeneration,
      rollbackGeneration: await port.rollbackGeneration(
        options.sessionId,
        options.targetGeneration,
        { apply: options.execute === true }
      ),
    };
  }
  if (options.command === SESSION_KERNEL_COMMAND.recover) {
    return {
      command: SESSION_KERNEL_COMMAND.recover,
      recovery: await runMaintenanceRecovery({
          kernelSessionsDir: options.kernelSessionsDir,
        execute: options.execute === true,
      }),
    };
  }
  if (options.command === SESSION_KERNEL_COMMAND.status) {
    return {
      command: SESSION_KERNEL_COMMAND.status,
      status: await buildSessionKernelHealthReport({
        kernelSessionsDir: options.kernelSessionsDir,
          port,
      }),
    };
  }
  if (options.command === SESSION_KERNEL_COMMAND.doctor) {
    return {
      command: SESSION_KERNEL_COMMAND.doctor,
      health: await buildSessionKernelHealthReport({
        kernelSessionsDir: options.kernelSessionsDir,
          port,
      }),
    };
  }
  if (options.command === SESSION_KERNEL_COMMAND.compress) {
    const sessionIds = options.sessionId
      ? [options.sessionId]
      : (await port.list()).map((item) => item.sessionId);
    const results: CompressKernelSessionLogResult[] = [];
    for (const sessionId of sessionIds) {
      try {
        results.push(
          await compressKernelSessionLog({
            kernelRoot: options.kernelSessionsDir,
            sessionId,
            dryRun: options.execute !== true,
          })
        );
      } catch (err) {
        // @ignore-catch — 单会话压缩失败转为结构化结果，不阻断批处理
        if (err instanceof SessionAlreadyOwnedError) {
          kernelMetrics.inc(KERNEL_METRIC.compressionSkippedBusy);
          results.push({
            sessionId,
            compressed: false,
            dryRun: options.execute !== true,
            reason: 'skipped-conflict',
          });
          continue;
        }
        kernelMetrics.inc(KERNEL_METRIC.compressionFailures);
        results.push({
          sessionId,
          compressed: false,
          dryRun: options.execute !== true,
          reason: 'compress-error',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return {
      command: SESSION_KERNEL_COMMAND.compress,
      compression: { results },
    };
  }
  if (options.command === SESSION_KERNEL_COMMAND.soak) {
    const health = await buildSessionKernelHealthReport({
      kernelSessionsDir: options.kernelSessionsDir,
      port,
    });
    if (options.runtimeHealthFilePath) {
      const raw = await fs.readFile(options.runtimeHealthFilePath, 'utf-8');
      const parsed = JSON.parse(raw) as {
        sessionKernel?: { metrics?: Record<string, unknown> };
      };
      const remoteMetrics = parsed.sessionKernel?.metrics;
      if (!remoteMetrics || typeof remoteMetrics !== 'object') {
        throw new Error('runtime health report missing sessionKernel.metrics');
      }
      const merged = { ...health.metrics };
      for (const key of Object.keys(merged) as Array<keyof typeof merged>) {
        const value = remoteMetrics[key];
        if (typeof value === 'number' && Number.isFinite(value)) {
          merged[key] = value;
        }
      }
      health.metrics = merged;
    }
    const failures: string[] = [];
    const warnings: string[] = [];
    const fatalKeys: KernelMetricKey[] = [
      KERNEL_METRIC.durabilityFlushFailed,
      KERNEL_METRIC.recoveryFailures,
      KERNEL_METRIC.writerPoisoned,
      KERNEL_METRIC.ownershipLost,
      KERNEL_METRIC.policyCorrupt,
      KERNEL_METRIC.compressionFailures,
    ];
    for (const key of fatalKeys) {
      if (health.metrics[key] > 0) failures.push(key);
    }
    if (health.unreadableSessions > 0) {
      failures.push('unreadableSessions');
    }
    if (health.pendingMaintenance.pending.length > 0) {
      failures.push('pendingMaintenance');
    }
    if (health.pendingMaintenance.corrupt.length > 0) {
      failures.push('corruptMaintenanceJournal');
    }
    for (const session of health.sessions) {
      if (!session.seqContiguous) {
        failures.push(`sequenceGap:${session.sessionId}`);
      }
    }
    if (health.metrics.policyDegraded > 0) {
      warnings.push(KERNEL_METRIC.policyDegraded);
    }
    if (health.metrics.snapshotWriteFailed > 0) {
      warnings.push(KERNEL_METRIC.snapshotWriteFailed);
    }
    if (health.metrics.snapshotCorruptDiscarded > 0) {
      warnings.push(KERNEL_METRIC.snapshotCorruptDiscarded);
    }
    for (const sessionId of health.derivedCache.corruptedSnapshotSessions) {
      warnings.push(`corruptedSnapshot:${sessionId}`);
    }
    return {
      command: SESSION_KERNEL_COMMAND.soak,
      soak: {
        ok: failures.length === 0,
        failures,
        warnings,
        health,
      },
    };
  }
  throw new Error(`unsupported maintenance command: ${options.command}`);
}

