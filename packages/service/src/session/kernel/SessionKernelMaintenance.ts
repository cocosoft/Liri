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
  type ShadowScanBatchResult,
} from './SessionShadowScanner';

export const SESSION_KERNEL_COMMAND = {
  preflight: 'preflight',
  migrate: 'migrate',
  shadow: 'shadow',
  rollback: 'rollback',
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
    };

export async function runSessionKernelMaintenance(
  options: SessionKernelMaintenanceOptions
): Promise<SessionKernelMaintenanceResult> {
  const port = new JsonlSessionPersistence(options.kernelSessionsDir);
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
  const policy = options.policyFilePath
    ? await new SessionCanaryPolicyStore(options.policyFilePath).load()
    : { ...DEFAULT_SESSION_CANARY_POLICY };
  return {
    command: SESSION_KERNEL_COMMAND.preflight,
    preflight: await buildSessionMigrationPreflight({
      legacySessionsDir: options.legacySessionsDir,
      port,
      policy,
    }),
  };
}
