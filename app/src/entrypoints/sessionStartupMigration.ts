/**
 * v0.5.0：启动期一次性单向迁移（旧 v0/v1 → events.jsonl v2）。
 *
 * 双轨金丝雀路由/影子比对/反向导出已退休：仅保留这条极薄的启动升级漏斗。
 * - 先备份旧目录到 `<dataDir>/backups/legacy-v0.4-<timestamp>/<sessionId>`；
 * - 仅迁移还没有内核事件的旧会话；已迁移/空目录跳过；
 * - 单会话失败不阻断其他会话与启动。
 */
import fs from 'fs/promises';
import path from 'path';
import { getLogger } from '@openliri/infra/monitoring';
import {
  resolveScopedDataDir,
  resolveWorktreeHash,
} from '@openliri/infra/environment';
import { JsonlSessionPersistence } from '@openliri/service/session/kernel/JsonlSessionPersistence';
import {
  inventoryLegacySessions,
  type LegacyMigrationBatchItemResult,
} from '@openliri/service/session/kernel/LegacyMigrationBatch';
import { migrateLegacyEventsToKernel } from '@openliri/service/session/kernel/LegacyEventsMigration';
import { migrateLegacyMessagesToKernel } from '@openliri/service/session/kernel/LegacyMessagesMigration';

const logger = getLogger('entrypoints:session-startup-migration');

export interface StartupOneWayMigrationReport {
  backupDir: string;
  total: number;
  migrated: number;
  skippedExisting: number;
  failed: number;
  items: LegacyMigrationBatchItemResult[];
}

async function copyDirRecursive(source: string, target: string): Promise<void> {
  await fs.mkdir(target, { recursive: true });
  const entries = await fs.readdir(source, { withFileTypes: true });
  for (const entry of entries) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) await copyDirRecursive(from, to);
    else if (entry.isFile()) await fs.copyFile(from, to);
  }
}

export async function runStartupOneWayMigration(options?: {
  dataDir?: string;
  worktreeHash?: string;
  legacySessionsDir?: string;
  backupDir?: string;
  execute?: boolean;
  now?: number;
}): Promise<StartupOneWayMigrationReport> {
  const dataDir = options?.dataDir ?? resolveScopedDataDir();
  const hash = options?.worktreeHash ?? resolveWorktreeHash();
  const legacySessionsDir =
    options?.legacySessionsDir ?? path.join(dataDir, 'sessions', hash);
  const kernelRoot = path.join(dataDir, 'session-kernel');
  const execute = options?.execute !== false;
  const backupDir =
    options?.backupDir ??
    path.join(dataDir, 'backups', `legacy-v0.4-${options?.now ?? Date.now()}`);
  const port = new JsonlSessionPersistence(kernelRoot);
  const inventory = await inventoryLegacySessions({ legacySessionsDir, port });
  const items: LegacyMigrationBatchItemResult[] = [];
  for (const inv of inventory.items) {
    if (inv.status === 'already-migrated') {
      items.push({
        sessionId: inv.sessionId,
        status: 'skipped-existing',
        lossy: inv.estimatedLossy,
        appendedEvents: 0,
        warnings: inv.warnings,
      });
      continue;
    }
    if (inv.status === 'empty') {
      items.push({
        sessionId: inv.sessionId,
        status: 'empty',
        lossy: false,
        appendedEvents: 0,
        warnings: inv.warnings,
      });
      continue;
    }
    if (inv.status !== 'ready') {
      items.push({
        sessionId: inv.sessionId,
        status: inv.status === 'unreadable' ? 'unreadable' : 'missing-legacy',
        lossy: inv.estimatedLossy,
        appendedEvents: 0,
        warnings: inv.warnings,
      });
      continue;
    }
    if (!execute) {
      items.push({
        sessionId: inv.sessionId,
        status: 'would-migrate',
        lossy: inv.estimatedLossy,
        appendedEvents: 0,
        warnings: inv.warnings,
      });
      continue;
    }
    try {
      // 先备份旧会话目录，再单向迁移；备份失败则跳过该会话（不冒险丢原始数据）
      const sourceDir = path.dirname(inv.legacyFilePath);
      await copyDirRecursive(sourceDir, path.join(backupDir, inv.sessionId));
      const result =
        inv.migrationSource === 'events'
          ? await migrateLegacyEventsToKernel({
              legacyFilePath: inv.legacyFilePath,
              sessionId: inv.sessionId,
              port,
            })
          : await migrateLegacyMessagesToKernel({
              legacyFilePath: inv.legacyFilePath,
              sessionId: inv.sessionId,
              port,
            });
      items.push({
        sessionId: inv.sessionId,
        status:
          result.status === 'migrated'
            ? 'migrated'
            : result.status === 'skipped-existing'
              ? 'skipped-existing'
              : result.status === 'interrupted'
                ? 'migration-failed'
                : 'empty',
        lossy: result.lossy,
        appendedEvents: result.appendedEvents,
        warnings: result.warnings,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn('启动期迁移单会话失败（继续其他会话）', {
        sessionId: inv.sessionId,
        error: message,
      });
      items.push({
        sessionId: inv.sessionId,
        status: 'migration-failed',
        lossy: inv.estimatedLossy,
        appendedEvents: 0,
        warnings: [...inv.warnings, message],
      });
    }
  }
  return {
    backupDir,
    total: items.length,
    migrated: items.filter((i) => i.status === 'migrated').length,
    skippedExisting: items.filter((i) => i.status === 'skipped-existing').length,
    failed: items.filter((i) => i.status === 'migration-failed').length,
    items,
  };
}
