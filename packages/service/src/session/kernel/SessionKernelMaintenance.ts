/**
 * 阶段 P3（2026-12-22）：会话内核维护命令入口（CLI/HTTP 共用编排）。
 *
 * 支持：
 * - preflight：只读预检（inventory + 影子 + canary 门禁）；
 * - migrate：批量迁移（默认 dry-run，execute=true 才写入）；
 * - shadow：旧会话目录只读影子扫描。
 */
import fs from 'fs/promises';
import path from 'path';
import type { LiriEvent } from '../types/events';
import { JsonlSessionPersistence } from './JsonlSessionPersistence';
import {
  DEFAULT_SESSION_CANARY_POLICY,
  SessionCanaryPolicyStore,
} from './SessionCanaryPolicy';
import {
  rollbackKernelSessionToLegacy,
  type RollbackKernelSessionResult,
} from './SessionCanaryRollback';
import {
  buildSessionMigrationPreflight,
  type SessionMigrationPreflightReport,
} from './SessionMigrationPreflight';
import {
  migrateLegacySessionsBatch,
  type LegacyMigrationBatchReport,
} from './LegacyMigrationBatch';
import {
  scanLegacySessionsDirectoryShadow,
  scanSessionShadow,
  type ShadowScanBatchResult,
  type ShadowScanResult,
} from './SessionShadowScanner';
import {
  redactSensitiveText,
  renderSessionDiffReportHtml,
  type SessionCanonicalDiffReport,
} from './SessionCanonicalDigest';
import {
  bisectFirstDivergentEventSegment,
  summarizeSessionEventSegments,
  type EventPrefixBisectionResult,
  type SegmentableEvent,
  type SessionEventSegmentSummary,
} from './SessionEventSegmentation';
import { parseLegacyEventsJsonl } from './LegacyEventsMigration';
import { deriveSessionSurface } from './SessionSurfaceProjection';
import { computeCanonicalSessionDigest } from './SessionCanonicalDigest';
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
  promoteShadowVerifiedSessions,
  type SessionCanaryPromotionReport,
} from './SessionCanaryPromotion';
import {
  executeLegacyCleanup,
  type LegacyCleanupExecutionResult,
} from './LegacySessionCleanup';
import {
  upgradeKernelSessionFormats,
  type UpgradeSessionFormatsReport,
} from './SessionFormatUpgrade';

export const SESSION_KERNEL_COMMAND = {
  preflight: 'preflight',
  migrate: 'migrate',
  shadow: 'shadow',
  rollback: 'rollback',
  status: 'status',
  verify: 'verify',
  rollbackGeneration: 'rollback-generation',
  doctor: 'doctor',
  compress: 'compress',
  soak: 'soak',
  recover: 'recover',
  promote: 'promote',
  cleanupLegacy: 'cleanup-legacy',
  upgradeFormat: 'upgrade-format',
  diff: 'diff',
  bisect: 'bisect',
  replay: 'replay',
} as const;

export type SessionKernelCommand =
  (typeof SESSION_KERNEL_COMMAND)[keyof typeof SESSION_KERNEL_COMMAND];

export interface SessionKernelMaintenanceOptions {
  command: SessionKernelCommand;
  legacySessionsDir: string;
  kernelSessionsDir: string;
  policyFilePath?: string;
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
  /** diff 专用：附加 HTML 可读报告 */
  htmlReport?: boolean;
  /** diff 专用：首个分歧事件前后展开的原始事件窗口半径（0=不展开） */
  window?: number;
}

export type SessionKernelMaintenanceResult =
  | {
      command: typeof SESSION_KERNEL_COMMAND.preflight;
      preflight: SessionMigrationPreflightReport;
    }
  | {
      command: typeof SESSION_KERNEL_COMMAND.migrate;
      migration: LegacyMigrationBatchReport;
    }
  | {
      command: typeof SESSION_KERNEL_COMMAND.shadow;
      shadow: ShadowScanBatchResult;
    }
  | {
      command: typeof SESSION_KERNEL_COMMAND.rollback;
      rollback: RollbackKernelSessionResult;
    }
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
      command: typeof SESSION_KERNEL_COMMAND.promote;
      promotion: SessionCanaryPromotionReport;
    }
  | {
      command: typeof SESSION_KERNEL_COMMAND.cleanupLegacy;
      cleanup: LegacyCleanupExecutionResult;
    }
  | {
      command: typeof SESSION_KERNEL_COMMAND.upgradeFormat;
      upgradeFormat: UpgradeSessionFormatsReport;
    }
  | {
      command: typeof SESSION_KERNEL_COMMAND.diff;
      diff: ShadowScanResult;
      canonicalDiff?: SessionCanonicalDiffReport;
      htmlReport?: string;
      segments?: SessionEventSegmentSummary[];
      eventWindow?: Array<{ seq: number; type: string; preview: string }>;
      sources?: { legacyPath: string; kernel: string; readOnly: boolean };
      preflight?: {
        ok: boolean;
        status: ShadowScanResult['status'];
        badLines: number;
        reason?: string;
      };
    }
  | {
      command: typeof SESSION_KERNEL_COMMAND.bisect;
      sessionId: string;
      bisect: EventPrefixBisectionResult;
      sources: { legacyPath: string; kernel: string; readOnly: boolean };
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
  if (options.command === SESSION_KERNEL_COMMAND.cleanupLegacy) {
    if (!options.backupDir) {
      throw new Error('cleanup-legacy requires backupDir');
    }
    return {
      command: SESSION_KERNEL_COMMAND.cleanupLegacy,
      cleanup: await executeLegacyCleanup({
        legacySessionsDir: options.legacySessionsDir,
        kernelSessionsDir: options.kernelSessionsDir,
        ...(options.policyFilePath
          ? { policyFilePath: options.policyFilePath }
          : {}),
        backupDir: options.backupDir,
        execute: options.execute === true,
      }),
    };
  }
  if (options.command === SESSION_KERNEL_COMMAND.promote) {
    if (!options.policyFilePath) {
      throw new Error('promote requires policyFilePath');
    }
    return {
      command: SESSION_KERNEL_COMMAND.promote,
      promotion: await promoteShadowVerifiedSessions({
        policyFilePath: options.policyFilePath,
        legacySessionsDir: options.legacySessionsDir,
        kernelSessionsDir: options.kernelSessionsDir,
        execute: options.execute === true,
      }),
    };
  }
  if (options.command === SESSION_KERNEL_COMMAND.migrate) {
    return {
      command: SESSION_KERNEL_COMMAND.migrate,
      migration: await migrateLegacySessionsBatch({
        legacySessionsDir: options.legacySessionsDir,
        port,
        execute: options.execute === true,
      }),
    };
  }
  if (options.command === SESSION_KERNEL_COMMAND.shadow) {
    return {
      command: SESSION_KERNEL_COMMAND.shadow,
      shadow: await scanLegacySessionsDirectoryShadow({
        legacySessionsDir: options.legacySessionsDir,
        port,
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
    });
    return {
      command: SESSION_KERNEL_COMMAND.replay,
      sessionId: options.sessionId,
      replay,
    };
  }
  if (options.command === SESSION_KERNEL_COMMAND.bisect) {
    if (!options.sessionId) throw new Error('bisect requires sessionId');
    const legacyEventsPath = path.join(
      options.legacySessionsDir,
      options.sessionId,
      'events.jsonl'
    );
    let legacyRaw: string;
    try {
      legacyRaw = await fs.readFile(legacyEventsPath, 'utf-8');
    } catch {
      throw new Error(
        `bisect requires legacy events.jsonl: ${legacyEventsPath}`
      );
    }
    const parsedLegacy = parseLegacyEventsJsonl(legacyRaw);
    const legacyEvents = parsedLegacy.events as unknown as SegmentableEvent[];
    let kernelEvents: LiriEvent[] = [];
    try {
      const reader = await port.openReadOnly(options.sessionId);
      try {
        for await (const event of reader.readAll()) kernelEvents.push(event);
      } finally {
        await reader.close();
      }
    } catch {
      throw new Error(`bisect: kernel session unreadable: ${options.sessionId}`);
    }
    const deriveDigest = (events: readonly SegmentableEvent[]) => {
      const messages = deriveSessionSurface(events as never).messages;
      const lastSeq = events.length > 0 ? events[events.length - 1]!.seq : 0;
      return computeCanonicalSessionDigest({
        sessionId: options.sessionId!,
        generation: 1,
        lastSeq,
        eventCount: events.length,
        messages: messages as unknown as Array<{ role: string }>,
      });
    };
    const bisect = bisectFirstDivergentEventSegment({
      leftEvents: legacyEvents,
      rightEvents: kernelEvents as unknown as SegmentableEvent[],
      deriveDigest,
    });
    return {
      command: SESSION_KERNEL_COMMAND.bisect,
      sessionId: options.sessionId,
      bisect,
      sources: {
        legacyPath: legacyEventsPath,
        kernel: 'session-kernel events (read-only)',
        readOnly: true,
      },
    };
  }
  if (options.command === SESSION_KERNEL_COMMAND.diff) {
    if (!options.sessionId) {
      throw new Error('diff requires sessionId');
    }
    const legacyDir = path.join(options.legacySessionsDir, options.sessionId);
    const candidates = [
      path.join(legacyDir, 'messages.jsonl'),
      path.join(legacyDir, 'events.jsonl'),
    ];
    let legacyFilePath: string | null = null;
    for (const candidate of candidates) {
      try {
        await fs.access(candidate);
        legacyFilePath = candidate;
        break;
      } catch {
        // 尝试下一个候选（v0 messages / v1 events）
      }
    }
    if (!legacyFilePath) {
      throw new Error(`diff: legacy session file not found: ${legacyDir}`);
    }
    const diff = await scanSessionShadow({
      sessionId: options.sessionId,
      legacyFilePath,
      port,
    });
    // Phase C：只读读取内核事件用于紧凑分段表与（可选）最小分歧窗口，不写盘
    let kernelEvents: LiriEvent[] = [];
    try {
      const reader = await port.openReadOnly(options.sessionId);
      try {
        for await (const event of reader.readAll()) {
          kernelEvents.push(event);
        }
      } finally {
        await reader.close();
      }
    } catch {
      // @ignore-catch — 内核不存在/不可读时 diff 仍返回影子对比结果与来源标注
      kernelEvents = [];
    }
    const segments = summarizeSessionEventSegments(kernelEvents);
    const firstSeq = diff.canonicalDiff?.firstDivergence?.eventSeq;
    const radius = Math.max(0, Math.floor(options.window ?? 0));
    let eventWindow:
      | Array<{ seq: number; type: string; preview: string }>
      | undefined;
    if (radius > 0 && firstSeq !== undefined && kernelEvents.length > 0) {
      const idx = kernelEvents.findIndex((e) => e.seq === firstSeq);
      if (idx >= 0) {
        eventWindow = kernelEvents
          .slice(Math.max(0, idx - radius), idx + radius + 1)
          .map((e) => ({
            seq: e.seq,
            type: e.type,
            preview: redactSensitiveText(
              JSON.stringify(e.data ?? {})
            ).slice(0, 300),
          }));
      }
    }
    return {
      command: SESSION_KERNEL_COMMAND.diff,
      diff,
      ...(diff.canonicalDiff
        ? {
            canonicalDiff: diff.canonicalDiff,
            ...(options.htmlReport
              ? { htmlReport: renderSessionDiffReportHtml(diff.canonicalDiff) }
              : {}),
          }
        : {}),
      ...(segments.length > 0 ? { segments } : {}),
      ...(eventWindow ? { eventWindow } : {}),
      sources: {
        legacyPath: legacyFilePath,
        kernel: 'session-kernel events (read-only)',
        readOnly: true,
      },
      preflight: {
        ok: diff.status === 'compared' && diff.badLines === 0,
        status: diff.status,
        badLines: diff.badLines,
        ...(diff.status === 'compared'
          ? diff.badLines > 0
            ? { reason: 'bad-lines' }
            : {}
          : { reason: diff.status }),
      },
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
  if (options.command === SESSION_KERNEL_COMMAND.rollback) {
    if (!options.sessionId) {
      throw new Error('rollback requires sessionId');
    }
    if (!options.policyFilePath) {
      throw new Error('rollback requires policyFilePath');
    }
    const legacyFilePath = path.join(
      options.legacySessionsDir,
      options.sessionId,
      'messages.jsonl'
    );
    await fs.mkdir(path.dirname(legacyFilePath), { recursive: true });
    const store = new SessionCanaryPolicyStore(options.policyFilePath);
    const rollback = await rollbackKernelSessionToLegacy({
      sessionId: options.sessionId,
      port,
      store,
      legacyFilePath,
    });
    return { command: SESSION_KERNEL_COMMAND.rollback, rollback };
  }
  if (options.command === SESSION_KERNEL_COMMAND.recover) {
    return {
      command: SESSION_KERNEL_COMMAND.recover,
      recovery: await runMaintenanceRecovery({
        legacySessionsDir: options.legacySessionsDir,
        kernelSessionsDir: options.kernelSessionsDir,
        ...(options.policyFilePath
          ? { policyFilePath: options.policyFilePath }
          : {}),
        execute: options.execute === true,
      }),
    };
  }
  const policy = options.policyFilePath
    ? await new SessionCanaryPolicyStore(options.policyFilePath).load()
    : { ...DEFAULT_SESSION_CANARY_POLICY };
  if (options.command === SESSION_KERNEL_COMMAND.status) {
    return {
      command: SESSION_KERNEL_COMMAND.status,
      status: await buildSessionKernelHealthReport({
        kernelSessionsDir: options.kernelSessionsDir,
        legacySessionsDir: options.legacySessionsDir,
        port,
        policy,
      }),
    };
  }
  if (options.command === SESSION_KERNEL_COMMAND.doctor) {
    return {
      command: SESSION_KERNEL_COMMAND.doctor,
      health: await buildSessionKernelHealthReport({
        kernelSessionsDir: options.kernelSessionsDir,
        legacySessionsDir: options.legacySessionsDir,
        port,
        policy,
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
      legacySessionsDir: options.legacySessionsDir,
      port,
      policy,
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
  return {
    command: SESSION_KERNEL_COMMAND.preflight,
    preflight: await buildSessionMigrationPreflight({
      legacySessionsDir: options.legacySessionsDir,
      port,
      policy,
    }),
  };
}
